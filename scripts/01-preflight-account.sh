#!/usr/bin/env bash
###############################################################################
# 01-preflight-account.sh —— **换账号后开跑 deploy-all 之前**的一次性体检(可复用)
#
#   ./scripts/01-preflight-account.sh <aws-profile> [home-region] [second-region]
#
# 🔴 为什么必须有(docs/DEPLOY-RUNBOOK.md §0 的教训):2026-08-29 在一个共用账号上部署,
#   `deploy-all` 跑到**第 40 分钟**才撞墙,而两个失败点都是 30 秒能提前查出来的。
#   临时账号的权限**每个都裁得不一样**,所以换账号必须重跑体检,不能凭上次经验开跑。
#   这份手册以前只是**手册里的一串命令** —— 也就是每换一次账号就得人肉敲一遍(而人肉会漏)。
#
# 判据分两级:
#   ❌ 硬失败 = 不修就别开跑(整个部署没戏 / 必在半路炸)⇒ 非零退出
#   ⚠️ 软提示 = 能开跑但要知道边界(比如第三个 region 被组织策略拦 ⇒ 某些段注定只能登记)
#
# 🔴 只读 / 可逆:所有写探测都当场撤销(建角色即删、建桶即删、建 user pool 即删)。
# 🔴 只碰 `--profile` 指名的那个账号;账号号不进任何文件(只打尾 4 位)。
###############################################################################
set -uo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/.." && pwd)"

PROFILE="${1:-example-profile}"
REGION="${2:-us-east-1}"
REGION2="${3:-us-west-2}"
# 域外对照区:用来判「第三个 region 到底能不能用」(段 w5a 需要它)
REGION3="${KF_T3_REGION:-eu-west-1}"
P="--profile $PROFILE"

HARD=0; SOFT=0
ok()   { printf '  \033[1;32m✅\033[0m %s\n' "$*"; }
bad()  { printf '  \033[1;31m❌\033[0m %s\n' "$*"; HARD=$((HARD+1)); }
soft() { printf '  \033[1;33m⚠️\033[0m %s\n' "$*"; SOFT=$((SOFT+1)); }
sec()  { printf '\n\033[1;36m== %s ==\033[0m\n' "$*"; }

# ── 写探测的公共件 ──────────────────────────────────────────────────────────────
# 2026-11-30:三个账号同一秒起跑体检,探针桶按秒起名(桶名在所有 AWS 账号之间全球唯一)⇒ 互相撞名,
#   而脚本把任何建桶失败都读成「这个区被拒」⇒ 能用的区被报成硬失败;三次运行还共用同一个报错文件。
#   规则:① 探针对象的名字带本次运行的随机段 ② 报错文件每次运行一份 ③ 失败按错误码分三类,只有「被拒」才是这条路被禁:
#     被拒     —— AccessDenied 一类,以及认不出的错误(原话照打,宁可报被拒也不放行)
#     名字被占 —— 换一个名字马上再试
#     瞬时错   —— 限流 / 服务端 5xx / 连不上端点:等一下再试
#   试了 PROBE_TRIES 次仍是后两类 ⇒ 如实说「没量出来」,不说「被拒」。
PROBE_TRIES=4
ERRF="$(mktemp)"; trap 'rm -f "$ERRF"' EXIT
rand_hex() {
  local h; h=$(od -An -N4 -tx1 /dev/urandom 2>/dev/null | tr -d ' \n')
  [ "${#h}" -eq 8 ] || h=$(printf '%04x%04x' "$RANDOM" "$RANDOM")
  printf '%s' "$h"
}
uniq_tag() { printf '%s-%s' "$(date +%s)" "$(rand_hex)"; }
# AWS 的报错原话里会带完整账号号(「User: arn:aws:sts::<账号>:assumed-role/…」)⇒ 一律脱敏成尾 4 位
aws_err() { head -c 300 "$ERRF" | tr -d '\n' | sed "s/${ACCT:-000000000000}/…${ACCT: -4}/g"; }
classify_err() {   # 读 $ERRF,回显 denied | name-taken | transient
  local code; code=$(sed -n 's/.*An error occurred (\([A-Za-z0-9._]*\)).*/\1/p' "$ERRF" | head -n 1)
  case "$code" in
    BucketAlreadyExists|BucketAlreadyOwnedByYou|OperationAborted|EntityAlreadyExists) echo name-taken ;;
    SlowDown|Throttling|ThrottlingException|TooManyRequestsException|RequestLimitExceeded|ServiceUnavailable|InternalError|InternalFailure|RequestTimeout|RequestTimeoutException) echo transient ;;
    "") if grep -qiE 'could not connect|connect timeout|read timeout|connection was closed|connection reset|timed out' "$ERRF"; then echo transient; else echo denied; fi ;;
    *) echo denied ;;
  esac
}
# 一次写探测失败之后:回 0 = 值得再试(名字被占 ⇒ 调用方换名;瞬时错 ⇒ 这里先等),回 1 = 被拒,不用再试。$1 = 第几次;结论类别留在 LAST_KIND。
LAST_KIND=""
should_retry() {
  LAST_KIND=$(classify_err)
  case "$LAST_KIND" in
    name-taken) return 0 ;;
    transient) if [ "$1" -lt "$PROBE_TRIES" ]; then sleep $(( $1 * 2 )); fi; return 0 ;;
    *) return 1 ;;
  esac
}

sec "0) 身份(🔴 必须是你被授权写的那个 profile —— 凭证存在 ≠ 有授权)"
IDENT=$(aws sts get-caller-identity $P --region "$REGION" --output json 2>&1) || true
ACCT=$(printf '%s' "$IDENT" | python3 -c 'import json,sys;print(json.load(sys.stdin).get("Account",""))' 2>/dev/null || true)
if [ -z "$ACCT" ]; then
  bad "拿不到身份(凭证过期?):$(printf '%s' "$IDENT" | head -c 200)"
  printf '\n\033[1;31m体检中止:先刷新 %s 的凭证\033[0m\n' "$PROFILE"; exit 1
fi
ok "profile=$PROFILE 账号=…${ACCT: -4} 主控区=$REGION 第二区=$REGION2"
# ARN 里带账号号 ⇒ 打印前替换成尾 4 位(账号号不进任何输出)
printf '     ARN: %s\n' "$(printf '%s' "$IDENT" \
  | python3 -c 'import json,sys;print(json.load(sys.stdin).get("Arn",""))' 2>/dev/null \
  | sed "s/$ACCT/…${ACCT: -4}/g")"

sec "1) 目标 region 里有没有别人的负载(往别人的 workshop region 里塞资源会撞配额、也给对方造 drift)"
for R in "$REGION" "$REGION2"; do
  ST=$(aws cloudformation list-stacks $P --region "$R" --stack-status-filter CREATE_COMPLETE UPDATE_COMPLETE CREATE_IN_PROGRESS \
        --query 'StackSummaries[].StackName' --output text 2>/dev/null | tr '\t' '\n' | grep -v '^$' || true)
  N=$(printf '%s' "$ST" | grep -c . || true); NB=$(printf '%s' "$ST" | grep -vc '^Bgp\|^CDKToolkit' || true)
  if [ "${NB:-0}" -gt 0 ]; then
    soft "$R 有 ${NB} 个**非本平台**的栈(别人的负载?):$(printf '%s' "$ST" | grep -v '^Bgp\|^CDKToolkit' | head -5 | tr '\n' ' ')"
  else
    ok "$R 干净(${N:-0} 个栈,全是本平台 / CDKToolkit)"
  fi
done

sec "2) VPC 配额(region 级默认上限 5;满了第一步就 VpcLimitExceeded)"
for R in "$REGION" "$REGION2"; do
  N=$(aws ec2 describe-vpcs $P --region "$R" --query 'length(Vpcs)' --output text 2>/dev/null || echo "?")
  if [ "$N" = "?" ]; then bad "$R describe-vpcs 失败"
  elif [ "$N" -ge 5 ]; then bad "$R VPC $N/5 已满 ⇒ 走 RUNBOOK §2 导入现有 VPC(EXISTING_VPC_ID=…)"
  else ok "$R VPC $N/5"; fi
done

sec "3) EIP 用量(主控区控制面 VPC 的 2 个 NAT 网关各占 1 个 EIP;执行环境零出网不占 EIP;临时账号常见上限 5/区)"
for R in "$REGION" "$REGION2"; do
  N=$(aws ec2 describe-addresses $P --region "$R" --query 'length(Addresses)' --output text 2>/dev/null || true)
  case "$N" in
    ''|*[!0-9]*) soft "$R describe-addresses 读不到数(权限?)";;
    *) if [ "$N" -ge 4 ]; then soft "$R EIP 已占 $N/5 —— 若这是主控区,装控制面 VPC(2 个 NAT)可能撞配额(负向夹具要先腾)"
       else ok "$R EIP 已占 $N"; fi;;
  esac
done

sec "4) IAM 建角色(平台要建几十个角色;⚠️ 探测的 --description 不许写中文,IAM 该字段只收 Latin)"
ROLE_MADE=""; LAST_KIND=""
for N in $(seq 1 "$PROBE_TRIES"); do
  RN="bgp-preflight-probe-$(uniq_tag)"
  if aws iam create-role $P --role-name "$RN" --description "preflight probe" \
       --assume-role-policy-document '{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Principal":{"Service":"lambda.amazonaws.com"},"Action":"sts:AssumeRole"}]}' \
       >/dev/null 2>"$ERRF"; then
    ROLE_MADE=1; break
  fi
  should_retry "$N" || break
done
if [ -n "$ROLE_MADE" ]; then
  aws iam delete-role $P --role-name "$RN" >/dev/null 2>&1 && ok "可建角色(已删除探针角色)" || soft "角色建出来了但删不掉:$RN(手工清)"
elif [ "$LAST_KIND" = "denied" ]; then
  bad "不能建 IAM 角色 ⇒ 整个部署没戏:$(aws_err)"
else
  bad "建 IAM 角色没量出来(不是被拒;试了 $PROBE_TRIES 次,最后一次 $LAST_KIND)⇒ 重跑体检:$(aws_err)"
fi

sec "5) 🔴 Cognito 管理写(最常被裁、而且失败得最晚 —— 在第 11 步)"
PID=""; LAST_KIND=""
for N in $(seq 1 "$PROBE_TRIES"); do
  PID=$(aws cognito-idp create-user-pool $P --region "$REGION" --pool-name "bgp-preflight-$(uniq_tag)" \
          --query 'UserPool.Id' --output text 2>"$ERRF" || true)
  if [ -n "$PID" ] && [ "$PID" != "None" ]; then break; fi
  PID=""
  should_retry "$N" || break
done
if [ -z "$PID" ] && [ "$LAST_KIND" = "denied" ]; then
  bad "连 CreateUserPool 都不行 ⇒ 见 RUNBOOK §3(引导 Lambda 路径 B):$(aws_err)"
elif [ -z "$PID" ]; then
  bad "CreateUserPool 没量出来(不是被拒;试了 $PROBE_TRIES 次,最后一次 $LAST_KIND)⇒ 重跑体检:$(aws_err)"
else
  FAIL=""
  aws cognito-idp create-group $P --region "$REGION" --user-pool-id "$PID" --group-name probe >/dev/null 2>&1 || FAIL="$FAIL CreateGroup"
  aws cognito-idp admin-create-user $P --region "$REGION" --user-pool-id "$PID" --username probe --message-action SUPPRESS >/dev/null 2>&1 || FAIL="$FAIL AdminCreateUser"
  aws cognito-idp admin-set-user-password $P --region "$REGION" --user-pool-id "$PID" --username probe --password "Pf-$(date +%s)Aa!" --permanent >/dev/null 2>&1 || FAIL="$FAIL AdminSetUserPassword"
  aws cognito-idp admin-add-user-to-group $P --region "$REGION" --user-pool-id "$PID" --username probe --group-name probe >/dev/null 2>&1 || FAIL="$FAIL AdminAddUserToGroup"
  aws cognito-idp delete-user-pool $P --region "$REGION" --user-pool-id "$PID" >/dev/null 2>&1 || soft "探针 user pool 没删掉:$PID(手工清)"
  if [ -n "$FAIL" ]; then
    soft "Cognito 管理写被裁:$FAIL ⇒ 第 11 步会走 RUNBOOK §3 的引导 Lambda(路径 B);它**不会**中止部署"
  else
    ok "Cognito 五个管理动作全放行(路径 A 直连,行为与从前一致)"
  fi
fi

sec "6) 🔴 cdk.out 里有没有**别的账号**的 asset 桶名(2026-09-19 真踩到)"
# 为什么单列一条:asset 自愈会读 `cdk.out/*.assets.json` 的 bucketName。换账号后那里还留着上一个
# 账号的桶名,自愈的 fail-closed 护栏会当场拒绝并要求删 cdk.out —— 提前查掉,省一轮 40 分钟。
if [ -d "$ROOT/infra/cdk.out" ]; then
  FOREIGN=$(grep -ho '"bucketName": *"[^"]*"' "$ROOT"/infra/cdk.out/*.assets.json 2>/dev/null \
            | sed 's/.*"\(cdk-[^"]*\)".*/\1/' | sort -u | grep -v -- "-$ACCT-" || true)
  if [ -n "$FOREIGN" ]; then
    bad "infra/cdk.out 里有别的账号的 asset 桶(自愈会 fail-closed 拒绝)⇒ 先 rm -rf infra/cdk.out;涉及 $(printf '%s\n' "$FOREIGN" | grep -c .) 个($(printf '%s' "$FOREIGN" | tr '\n' ' ' | sed -E 's/([0-9]{3})[0-9]{5}([0-9]{4})/\1…\2/g'))"
  else
    ok "infra/cdk.out 的 asset 桶都属于本账号"
  fi
else
  ok "infra/cdk.out 不存在(干净起跑)"
fi

sec "7) Bedrock:🔴 列表里 ACTIVE 不算可用,必须**真 converse** 一次(候选链逐个试,任一通过即可)"
# 不再只探出厂默认一个:交给 resolve-home-model.sh 按
#   platform/ai-model.json 的 candidateModelIds(Claude Opus → GLM 5.3 → Kimi K3)逐候选展开本区推理配置并真 converse,
#   与 deploy-all 选型用的是**同一段逻辑**(这里只读、不写任何资源)。
CANDS=$(python3 -c "import json;c=json.load(open('$ROOT/platform/ai-model.json'));print(' / '.join(c.get('candidateModelIds') or [c['defaultModelId']]))" 2>/dev/null || true)
if [ -z "$CANDS" ]; then
  bad "读不到 platform/ai-model.json 的 defaultModelId / candidateModelIds"
else
  RES_ERR=$(mktemp)
  if MODEL=$(bash "$HERE/resolve-home-model.sh" "$PROFILE" "$REGION" 2>"$RES_ERR"); then
    ok "候选链($CANDS)里真 converse 通过的第一个:$MODEL(部署时会注入 BEDROCK_MODEL_ID)"
  else
    bad "候选链($CANDS)在 $REGION **一个都不可用**:$(tr '\n' ' ' <"$RES_ERR" | head -c 700)
       ⇒ 9 个 AI 消费点会集体哑火。先在该区开通模型访问;或部署后在 /settings「AI 模型」卡热配(秒级生效)"
  fi
  rm -f "$RES_ERR"
fi

sec "8) CDK bootstrap / docker / 依赖"
V=$(aws ssm get-parameter $P --region "$REGION" --name /cdk-bootstrap/hnb659fds/version --query 'Parameter.Value' --output text 2>/dev/null || true)
[ -n "$V" ] && ok "CDK bootstrap 版本 $V" || ok "未 bootstrap(deploy-all 第 2 步会做)"
docker version --format '{{.Server.Version}}' >/dev/null 2>&1 && ok "docker 可用($(docker version --format '{{.Server.Version}}' 2>/dev/null))" || bad "docker 不可用(ECS 镜像 + 3 个 AgentCore 镜像都在本地构建)"
docker buildx version >/dev/null 2>&1 && ok "buildx 可用" || bad "buildx 不可用"
# OpenMetadata 的镜像由部署机自己构建,底座、发行包、JRE 各来自一处;哪一处不通都要到部署中途才失败,这里先量。版本取自 Dockerfile,不另写一份
OM_DF="$ROOT/infra/images/openmetadata-server/Dockerfile"
OM_VER=$(sed -n 's/^ARG OPENMETADATA_VERSION=//p' "$OM_DF" | head -1)
ALPINE_VER=$(sed -n 's/^FROM .*alpine:\([0-9]*\.[0-9]*\).*/\1/p' "$OM_DF" | head -1)
# 这里的 curl 用命令行的代理(HTTPS_PROXY),构建镜像时用的是 Docker 自己配置里的代理(proxies):只配了其中一份时,量出来的不等于构建时的
DOCKER_CFG="${DOCKER_CONFIG:-${HOME:-}/.docker}/config.json"
DOCKER_PROXY=no; grep -q '"proxies"' "$DOCKER_CFG" 2>/dev/null && DOCKER_PROXY=yes
reach() { # 用途 可接受的状态码 地址
  local code; code=$(curl -sIL -o /dev/null -w '%{http_code}' --retry 2 --connect-timeout 10 --max-time 30 "$3" 2>/dev/null || true)
  if [[ " $2 " == *" $code "* ]]; then ok "$1 够得到"
  elif [ "$DOCKER_PROXY" = yes ]; then soft "$1 从命令行够不到(状态码 ${code:-无});Docker 另配了代理,构建时走那一份 ⇒ 先给命令行也配上同一个代理再量一次:$3"
  else bad "$1 够不到(状态码 ${code:-无})⇒ 先放通出口或配代理:$3"; fi
}
reach "镜像底座(AWS 公共镜像仓库)" "200 401" "https://public.ecr.aws/v2/"
reach "OpenMetadata 发行包(GitHub 发布页)" "200" "https://github.com/open-metadata/OpenMetadata/releases/download/${OM_VER}-release/openmetadata-${OM_VER}.tar.gz"
reach "Alpine 软件源(装 JRE)" "200" "https://dl-cdn.alpinelinux.org/alpine/v${ALPINE_VER}/main/x86_64/APKINDEX.tar.gz"
[ -n "${HTTPS_PROXY:-${https_proxy:-}}" ] && [ "$DOCKER_PROXY" = no ] \
  && soft "命令行配了代理,Docker 的配置里没有($DOCKER_CFG 的 proxies)⇒ 上面三处是经代理量的,构建镜像时用不到它;只能经代理出网的部署机要两处都配"
for D in infra platform; do
  [ -d "$ROOT/$D/node_modules" ] && ok "$D/node_modules 在" || bad "$D 缺依赖 ⇒ 先 (cd $D && npm ci),否则 CDK synth 直接 TSError"
done

sec "9) 🔴 region 放行面(只读探测不可信 —— 用**可逆的真写**量:建桶即删)"
# 「被拒」≠「这条路被禁」:要逐个 region 量。第三个 region 通不通决定段 w5a 是真跑还是只能登记。
# 回 0 = 可写 / 1 = 被拒 / 2 = 没量出来(名字被占或瞬时错,试了 PROBE_TRIES 次都没量成);原话在 PROBE_MSG,没删掉的探针桶在 PROBE_LEFT。
probe_region_write() {
  local r="$1" b n d
  PROBE_MSG=""; PROBE_LEFT=""; LAST_KIND=""
  if [ "$r" = "us-east-1" ]; then CBC=(); else CBC=(--create-bucket-configuration "LocationConstraint=$r"); fi
  for n in $(seq 1 "$PROBE_TRIES"); do
    b="bgp-scp-probe-$(uniq_tag)-$r"   # 桶名全球唯一 ⇒ 每次尝试一个新名字
    if aws s3api create-bucket $P --bucket "$b" --region "$r" "${CBC[@]}" >/dev/null 2>"$ERRF"; then
      for d in 1 2 3; do   # 刚建出来的桶偶尔要等一下才删得掉
        aws s3api delete-bucket $P --bucket "$b" --region "$r" >/dev/null 2>"$ERRF" && return 0
        sleep $(( d * 2 ))
      done
      PROBE_LEFT="$b"; PROBE_MSG="$(aws_err)"
      return 0
    fi
    PROBE_MSG="$(aws_err)"
    should_retry "$n" || return 1
  done
  return 2
}
for R in "$REGION" "$REGION2" "$REGION3"; do
  RC=0; probe_region_write "$R" || RC=$?
  if [ "$RC" = 0 ] && [ -z "$PROBE_LEFT" ]; then
    ok "$R 可写(探针桶已删)"
  elif [ "$RC" = 0 ]; then
    soft "$R 可写,但探针桶没删掉:$PROBE_LEFT(手工清):$PROBE_MSG"
  elif [ "$RC" = 1 ] && [ "$R" = "$REGION3" ]; then
    soft "$R 被拒(组织策略?)⇒ 第三个 region 这轮做不出来,段 w5a 只能**如实登记成环境限制**:$PROBE_MSG"
  elif [ "$RC" = 1 ]; then
    bad "$R 被拒 —— 这是要用的区!:$PROBE_MSG"
  elif [ "$R" = "$REGION3" ]; then
    soft "$R 没量出来(不是被拒;试了 $PROBE_TRIES 次,最后一次 $LAST_KIND)⇒ 第三个 region 能不能用这轮不知道,重跑体检再看:$PROBE_MSG"
  else
    bad "$R 没量出来(不是被拒;试了 $PROBE_TRIES 次,最后一次 $LAST_KIND)—— 这是要用的区,重跑体检:$PROBE_MSG"
  fi
done

printf '\n\033[1;36m== 体检结论 ==\033[0m\n'
if [ "$HARD" -gt 0 ]; then
  printf '\033[1;31m❌ 硬失败 %s 项 · ⚠️ 软提示 %s 项 —— 修完硬失败再开跑\033[0m\n' "$HARD" "$SOFT"
  exit 1
fi
printf '\033[1;32m✅ 硬项全过\033[0m · ⚠️ 软提示 %s 项(边界已知)\n' "$SOFT"
printf '   下一步:BGP_DEPLOY_MODE=production ./scripts/deploy-all.sh %s %s   (约 60–90 分钟)\n' "$PROFILE" "$REGION"
printf '          模式必填且定下后不许换:production = 客户生产(不造数、只建 admin);demo = 演示 / 验收环境(演示数据 + 测试账号)\n'
printf '   再下一步:docs/DEPLOY-RUNBOOK.md §4bis「换账号后把多 region 全链路重做出来」\n'
exit 0
