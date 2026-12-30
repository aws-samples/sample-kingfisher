#!/usr/bin/env bash
# scripts/01-preflight-account.sh 写探测的离线判据(假 aws / 假 sleep / 假 curl,零凭证、零真调用;真的执行脚本本体)。
#   起因(2026-11-30):三个账号同一秒起跑体检,探针桶按秒起名(桶名在所有 AWS 账号之间全球唯一)⇒ 互相撞名,
#   脚本把「名字被占」读成「这个区被拒」,能用的区被报成硬失败。
#   ① 同一秒起跑的两次运行,探针桶名互不相同,且都带随机段
#   ② 名字被占一次 ⇒ 换名再试 ⇒ 「可写」,不报「被拒」
#   ③ 名字一直被占 ⇒ 「没量出来(不是被拒」,试满次数
#   ④ AccessDenied ⇒ 「被拒」,不重试,原话里的账号号脱敏成尾 4 位
#   ⑤ 第三个 region 被拒 ⇒ 只是软提示
#   ⑥ 瞬时错(限流)一次后成功 ⇒ 「可写」;一直限流 ⇒ 「没量出来」
#   ⑦ 连不上端点(没有错误码)⇒ 「没量出来」,不是「被拒」
#   ⑧ 探针桶删不掉 ⇒ 软提示并点名桶名,不说「已删」
#   ⑨ 建角色:名字被占一次 ⇒ 可建;AccessDenied ⇒ 不能建;一直限流 ⇒ 没量出来
#   ⑩ 建 user pool:限流一次后成功 ⇒ 照常往下量;AccessDenied ⇒ 「连 CreateUserPool 都不行」
#   ⑪ 脚本里不再有按秒起名的探针对象,也不再有固定路径的报错文件
#   ⑫ 构建镜像要用的三处出口:够不到 ⇒ 硬项;Docker 另配了代理 ⇒ 软提示;只有命令行配了代理 ⇒ 提示构建时用不到它
set -uo pipefail
ROOT="${1:-$(cd "$(dirname "$0")/../../.." && pwd)}"
SCRIPT="$ROOT/scripts/01-preflight-account.sh"
[ -f "$SCRIPT" ] || { echo "❌ 找不到脚本:$SCRIPT"; exit 2; }
WORK=$(mktemp -d); trap 'rm -rf "$WORK"' EXIT
ACCT="acct00fixture7k9z"   # 夹具账号标识(含字母;脚本只取它的尾 4 位)
LAST4="${ACCT: -4}"

cat > "$WORK/sleep" <<'SH'
#!/usr/bin/env bash
exit 0
SH
cat > "$WORK/aws" <<'SH'
#!/usr/bin/env bash
# 假 aws。行为由环境变量给:
#   FAKE_S3="us-east-1=ok,us-west-2=taken1,eu-west-1=denied"   ok | taken1 | taken | denied | slow1 | slow | noconn
#   FAKE_S3_DELETE=fail        删桶一直失败
#   FAKE_ROLE=ok|taken1|denied|slow      FAKE_POOL=ok|slow1|denied
args="$*"; D="$FAKE_DIR"
bump() { local f="$D/$1.n" n; n=$(cat "$f" 2>/dev/null || echo 0); n=$((n + 1)); echo "$n" > "$f"; echo "$n"; }
err() { echo "An error occurred ($1) when calling the $2 operation: $3" >&2; exit 254; }
denied_msg="User: arn:aws:sts::$FAKE_ACCT:assumed-role/Fixture/op is not authorized to perform this action with an explicit deny in a service control policy"
case "$args" in
  *"sts get-caller-identity"*) echo "{\"Account\":\"$FAKE_ACCT\",\"Arn\":\"arn:aws:sts::$FAKE_ACCT:assumed-role/Fixture/op\"}"; exit 0 ;;
  *"ec2 describe-vpcs"*) echo 1; exit 0 ;;
  *"ec2 describe-addresses"*) echo 0; exit 0 ;;
  *"iam create-role"*)
    name=$(sed -E 's/.*--role-name ([^ ]+).*/\1/' <<<"$args"); echo "$name" >> "$D/roles"; n=$(bump role)
    case "${FAKE_ROLE:-ok}" in
      ok) exit 0 ;;
      taken1) [ "$n" -eq 1 ] && err EntityAlreadyExists CreateRole "Role with name $name already exists."; exit 0 ;;
      denied) err AccessDenied CreateRole "$denied_msg" ;;
      slow) err Throttling CreateRole "Rate exceeded" ;;
    esac ;;
  *"iam delete-role"*) exit 0 ;;
  *"cognito-idp create-user-pool"*)
    n=$(bump pool)
    case "${FAKE_POOL:-ok}" in
      ok) echo "pool_fixture"; exit 0 ;;
      slow1) [ "$n" -eq 1 ] && err TooManyRequestsException CreateUserPool "Rate exceeded"; echo "pool_fixture"; exit 0 ;;
      denied) err AccessDeniedException CreateUserPool "$denied_msg" ;;
    esac ;;
  *"cognito-idp"*) exit 0 ;;
  *"s3api create-bucket"*)
    b=$(sed -E 's/.*--bucket ([^ ]+).*/\1/' <<<"$args"); r=$(sed -E 's/.*--region ([^ ]+).*/\1/' <<<"$args")
    echo "$b" >> "$D/buckets-$r"; n=$(bump "s3-$r"); mode=ok
    for kv in ${FAKE_S3//,/ }; do [ "${kv%%=*}" = "$r" ] && mode="${kv#*=}"; done
    case "$mode" in
      ok) exit 0 ;;
      taken1) [ "$n" -eq 1 ] && err BucketAlreadyExists CreateBucket "The requested bucket name is not available."; exit 0 ;;
      taken) err BucketAlreadyExists CreateBucket "The requested bucket name is not available." ;;
      denied) err AccessDenied CreateBucket "$denied_msg" ;;
      slow1) [ "$n" -eq 1 ] && err SlowDown CreateBucket "Please reduce your request rate."; exit 0 ;;
      slow) err SlowDown CreateBucket "Please reduce your request rate." ;;
      noconn) echo "Could not connect to the endpoint URL: \"https://s3.$r.amazonaws.com/$b\"" >&2; exit 255 ;;
    esac ;;
  *"s3api delete-bucket"*)
    [ "${FAKE_S3_DELETE:-}" = "fail" ] && err NoSuchBucket DeleteBucket "The specified bucket does not exist"
    exit 0 ;;
  *"bedrock"*) echo "An error occurred (AccessDeniedException): fixture" >&2; exit 254 ;;
  *"ssm get-parameter"*) exit 254 ;;
  *) exit 0 ;;
esac
SH
cat > "$WORK/curl" <<'SH'
#!/usr/bin/env bash
# 假 curl:只答状态码。FAKE_REACH="地址片段=状态码 …"(空格隔开)点名哪一处答什么,没点名的答 200
url="${*: -1}"; code=200
for kv in ${FAKE_REACH:-}; do [[ "$url" == *"${kv%%=*}"* ]] && code="${kv#*=}"; done
echo "$url" >> "$FAKE_DIR/curl"; printf '%s' "$code"
SH
chmod +x "$WORK/aws" "$WORK/sleep" "$WORK/curl"
mkdir -p "$WORK/docker-plain" "$WORK/docker-proxy"
echo '{"proxies":{"default":{"httpsProxy":"http://proxy.example:3128"}}}' > "$WORK/docker-proxy/config.json"

fails=0; cases=0
pass() { cases=$((cases + 1)); echo "✅ $1"; }
fail() { cases=$((cases + 1)); fails=$((fails + 1)); echo "❌ $1"; [ -n "${2:-}" ] && printf '      %s\n' "$2"; }
# 跑一次脚本;输出(去掉颜色码)落 $WORK/out-<标签>,假 aws 的记录落 $WORK/d-<标签>/
run() {   # $1 = 标签;其余 = 环境变量赋值
  local tag="$1"; shift
  mkdir -p "$WORK/d-$tag"
  env HTTPS_PROXY= https_proxy= DOCKER_CONFIG="$WORK/docker-plain" "$@" FAKE_DIR="$WORK/d-$tag" FAKE_ACCT="$ACCT" PATH="$WORK:$PATH" bash "$SCRIPT" fixture-profile us-east-1 us-west-2 2>&1 \
    | sed -E 's/\x1b\[[0-9;]*m//g' > "$WORK/out-$tag"
}
line() { grep -F -- "$2" "$WORK/out-$1" | head -n 1; }            # 标签 + 片段 ⇒ 那一行
has() { if [ -n "$(line "$2" "$3")" ]; then pass "$1"; else fail "$1" "输出里没有「$3」;区放行面那一节:$(sed -n '/region 放行面/,/体检结论/p' "$WORK/out-$2" | tr '\n' '|' | cut -c1-600)"; fi; }
hasnt() { if [ -z "$(line "$2" "$3")" ]; then pass "$1"; else fail "$1" "输出里不该有「$3」:$(line "$2" "$3" | cut -c1-300)"; fi; }
mark() {   # 那一行的记号是不是期望的(✅ / ❌ / ⚠️)
  local l; l=$(line "$2" "$3")
  if [ -n "$l" ] && grep -qF -- "$4" <<<"$l"; then pass "$1"; else fail "$1" "期望这一行以 $4 标记:${l:-(没有这一行)}"; fi
}
count() { wc -l < "$WORK/d-$1/$2" 2>/dev/null | tr -d ' ' || echo 0; }
eq() { if [ "$2" = "$3" ]; then pass "$1"; else fail "$1" "期望 [$3] 实得 [$2]"; fi; }

# ① 同一秒起跑的两次运行
run a1 FAKE_S3="" & run a2 FAKE_S3="" & wait
ALL=$(cat "$WORK"/d-a1/buckets-* "$WORK"/d-a2/buckets-*)
eq "① 两次运行各量三个区,共起 6 个探针桶名" "$(wc -l <<<"$ALL" | tr -d ' ')" "6"
eq "① 6 个桶名互不相同(同一秒起跑也不撞)" "$(sort -u <<<"$ALL" | wc -l | tr -d ' ')" "6"
eq "① 桶名都带 8 位随机段" "$(grep -cE '^bgp-scp-probe-[0-9]+-[0-9a-f]{8}-[a-z0-9-]+$' <<<"$ALL")" "6"
has "① 全通时主控区报可写" a1 "us-east-1 可写(探针桶已删)"

# ② 名字被占一次
run b FAKE_S3="us-east-1=taken1"
mark "② 名字被占一次 ⇒ 换名再试 ⇒ 可写" b "us-east-1 可写(探针桶已删)" "✅"
hasnt "② 不报被拒" b "us-east-1 被拒"
eq "② 主控区试了两次,两个名字不同" "$(sort -u "$WORK/d-b/buckets-us-east-1" | wc -l | tr -d ' ')" "2"

# ③ 名字一直被占
run c FAKE_S3="us-west-2=taken"
mark "③ 名字一直被占 ⇒ 没量出来(硬项)" c "us-west-2 没量出来(不是被拒;试了 4 次,最后一次 name-taken)" "❌"
hasnt "③ 不报被拒" c "us-west-2 被拒"
eq "③ 试满 4 次" "$(count c buckets-us-west-2)" "4"

# ④ AccessDenied
run d FAKE_S3="us-east-1=denied"
mark "④ AccessDenied ⇒ 被拒(硬项)" d "us-east-1 被拒 —— 这是要用的区" "❌"
eq "④ 被拒不重试" "$(count d buckets-us-east-1)" "1"
has "④ 原话里的账号号脱敏成尾 4 位" d "arn:aws:sts::…$LAST4:assumed-role"
hasnt "④ 输出里没有完整账号标识" d "$ACCT"

# ⑤ 第三个 region 被拒
run e FAKE_S3="eu-west-1=denied"
mark "⑤ 第三个 region 被拒 ⇒ 软提示" e "eu-west-1 被拒(组织策略?)" "⚠️"

# ⑥ 瞬时错
run f1 FAKE_S3="us-east-1=slow1"
mark "⑥ 限流一次后成功 ⇒ 可写" f1 "us-east-1 可写(探针桶已删)" "✅"
run f2 FAKE_S3="us-east-1=slow"
mark "⑥ 一直限流 ⇒ 没量出来(硬项)" f2 "us-east-1 没量出来(不是被拒;试了 4 次,最后一次 transient)" "❌"
hasnt "⑥ 一直限流也不报被拒" f2 "us-east-1 被拒"

# ⑦ 连不上端点
run g FAKE_S3="eu-west-1=noconn"
mark "⑦ 第三个 region 连不上端点 ⇒ 没量出来(软提示),不是被拒" g "eu-west-1 没量出来(不是被拒" "⚠️"
hasnt "⑦ 不报被拒" g "eu-west-1 被拒"

# ⑧ 删不掉
run h FAKE_S3="" FAKE_S3_DELETE=fail
mark "⑧ 探针桶删不掉 ⇒ 软提示" h "us-east-1 可写,但探针桶没删掉:bgp-scp-probe-" "⚠️"
hasnt "⑧ 不说已删" h "us-east-1 可写(探针桶已删)"
has "⑧ 点名的就是建出来的那个桶" h "$(head -n 1 "$WORK/d-h/buckets-us-east-1")"

# ⑨ 建角色
run i1 FAKE_ROLE=taken1
mark "⑨ 角色名被占一次 ⇒ 可建角色" i1 "可建角色(已删除探针角色)" "✅"
eq "⑨ 两次用的角色名不同" "$(sort -u "$WORK/d-i1/roles" | wc -l | tr -d ' ')" "2"
run i2 FAKE_ROLE=denied
mark "⑨ AccessDenied ⇒ 不能建 IAM 角色(硬项)" i2 "不能建 IAM 角色 ⇒ 整个部署没戏" "❌"
eq "⑨ 被拒不重试" "$(count i2 roles)" "1"
run i3 FAKE_ROLE=slow
mark "⑨ 一直限流 ⇒ 没量出来(硬项)" i3 "建 IAM 角色没量出来(不是被拒;试了 4 次,最后一次 transient)" "❌"
hasnt "⑨ 一直限流不说不能建" i3 "不能建 IAM 角色"

# ⑩ 建 user pool
run j1 FAKE_POOL=slow1
mark "⑩ 限流一次后成功 ⇒ 五个管理动作照常量" j1 "Cognito 五个管理动作全放行" "✅"
run j2 FAKE_POOL=denied
mark "⑩ AccessDenied ⇒ 连 CreateUserPool 都不行(硬项)" j2 "连 CreateUserPool 都不行" "❌"

# ⑫ 构建镜像要用的三处出口
run k1 FAKE_REACH="public.ecr.aws=401"
for what in "镜像底座(AWS 公共镜像仓库)" "OpenMetadata 发行包(GitHub 发布页)" "Alpine 软件源(装 JRE)"; do
  mark "⑫ $what 够得到(镜像仓库答 401 也算)" k1 "$what 够得到" "✅"
done
eq "⑫ 地址里的版本号都取到了" "$(grep -cE '/download/[0-9]+\.[0-9]+\.[0-9]+-release/openmetadata-[0-9]+\.[0-9]+\.[0-9]+\.tar\.gz$|/alpine/v[0-9]+\.[0-9]+/main/' "$WORK/d-k1/curl")" "2"
run k2 FAKE_REACH="dl-cdn.alpinelinux.org=000"
mark "⑫ 有一处够不到 ⇒ 硬项" k2 "Alpine 软件源(装 JRE) 够不到(状态码 000)" "❌"
run k3 FAKE_REACH="dl-cdn.alpinelinux.org=000" DOCKER_CONFIG="$WORK/docker-proxy"
mark "⑫ 够不到、而 Docker 另配了代理 ⇒ 软提示" k3 "Alpine 软件源(装 JRE) 从命令行够不到" "⚠️"
run k4 HTTPS_PROXY="http://proxy.example:3128"
mark "⑫ 只有命令行配了代理 ⇒ 软提示" k4 "命令行配了代理,Docker 的配置里没有" "⚠️"
run k5 HTTPS_PROXY="http://proxy.example:3128" DOCKER_CONFIG="$WORK/docker-proxy"
hasnt "⑫ 两处都配了代理就不提示" k5 "命令行配了代理"

# ⑪ 源码棘轮
eq "⑪ 脚本里没有按秒起名的探针对象" "$(grep -cE '(probe|preflight)-\$\(date \+%s\)' "$SCRIPT")" "0"
eq "⑪ 脚本里没有固定路径的报错文件" "$(grep -c '/tmp/kf-scp-' "$SCRIPT")" "0"

echo
if [ "$fails" -eq 0 ]; then echo "✅ preflight 写探测离线判据全过($cases 条)"; exit 0; fi
echo "❌ preflight 写探测离线判据:$fails / $cases 条不过"; exit 1
