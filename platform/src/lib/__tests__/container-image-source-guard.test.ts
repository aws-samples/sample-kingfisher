/**
 * 容器镜像来源守卫:运行时只从本账号自己的 ECR 拉镜像,构建时的底座只取自 AWS 的公共镜像仓库;第三方镜像仓库一处都不用。
 *
 * 第三方仓库里的镜像可能被改指、被替换、被删除,匿名拉取还有限额;ECS 直接引用它时,任务重启的那一刻才会发现。
 * 规则:
 *   ① 栈代码(infra/lib、infra/bin)里不许直接引用镜像仓库:`fromRegistry` / `fromDockerRegistry` / `RepositoryImage`,也不把镜像写成字面量;
 *   ② 仓里每一个 Dockerfile 的外来镜像(FROM、COPY --from、RUN --mount、语法前端)只许来自 AWS 的公共镜像仓库 `public.ecr.aws`,没有例外;
 *   ③ 代码、脚本、模板与流水线里不出现第三方镜像仓库的地址,也不用命令行直接拉别处的镜像;流水线不指定别处的容器镜像;
 *      也不新建 Docker 构建器:新建出来的那个自己就是一个从 Docker Hub 拉的容器,Dockerfile 里看不出来;
 *   ④ OpenMetadata 的服务端与采集镜像同一个版本;服务端的发行包先核对散列值再解开。
 * 模板真正长什么样由 `infra/test/om-hardening/` 判,这里 spawn 真 bash 跑它并核对每一条都跑到了 —— 不接进来就只有手工才会跑。
 */
import { describe, it, expect } from "vitest";
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";

const REPO = resolve(__dirname, "..", "..", "..", "..");
const SKIP = /^(\..*|node_modules|cdk\.out.*|dist|coverage|target|qa-game)$/;

function walk(dir: string, hit: (name: string) => boolean): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    if (e.isDirectory()) return SKIP.test(e.name) ? [] : walk(join(dir, e.name), hit);
    return hit(e.name) ? [join(dir, e.name)] : [];
  });
}
const rel = (p: string) => relative(REPO, p).split("\\").join("/");

/** 一个 Dockerfile 里的指令行(续行并回一行;注释、空行不算)。 */
const instructions = (text: string) =>
  text.replace(/\\\r?\n/g, " ").split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));

/** 一个 Dockerfile 里所有「外来」的镜像:FROM、COPY --from、RUN --mount 的 from=,以及语法前端(# syntax=);引用前面某一段(名字或序号)的不算。 */
function foreignImages(text: string): string[] {
  const stages = new Set<string>();
  const out = [...text.matchAll(/^#\s*syntax\s*=\s*(\S+)/gim)].map((m) => m[1]);
  for (const line of instructions(text)) {
    const from = /^FROM\s+(?:--\S+\s+)*(\S+)(?:\s+AS\s+(\S+))?/i.exec(line);
    const used = from ? [from[1]] : [...line.matchAll(/(?:^COPY\s.*?--from=|--mount=\S*?\bfrom=)([^\s,]+)/gi)].map((m) => m[1]);
    out.push(...used.filter((i) => !stages.has(i.toLowerCase()) && (from || !/^\d+$/.test(i))));
    if (from?.[2]) stages.add(from[2].toLowerCase());
  }
  return out;
}

/** 第三方镜像仓库的地址。 */
const THIRD_PARTY = /\b(docker\.io|docker\.getcollate\.io|hub\.docker\.com|quay\.io|ghcr\.io|gcr\.io|registry\.k8s\.io|mcr\.microsoft\.com|registry\.gitlab\.com|nvcr\.io|cgr\.dev)\//;
/** 命令行里直接拉 / 跑一个镜像:短名没有仓库地址,缺省就去 Docker Hub ⇒ 同一行没写 public.ecr.aws 的一律算。 */
const PULLS = /\bdocker\s+(?:(?:container|image)\s+)?(?:run|pull|create)\b(?!.*public\.ecr\.aws\/)/;
/** 新建 Docker 构建器,或在流水线里用会新建它、会装跨架构模拟器的现成步骤:两样都从 Docker Hub 拉镜像。 */
const NEW_BUILDER = /\bbuildx\s+create\b|\bdocker\/setup-(?:buildx|qemu)-action\b/;
/** 栈代码里直接引用镜像仓库,或把镜像写成一个字面量。 */
const STACK_DIRECT = /\bfrom(Docker)?Registry\b|\bRepositoryImage\b|\bimage:\s*["'`](?!public\.ecr\.aws\/)/;

const isDockerfile = (name: string) =>
  /^(dockerfile|containerfile)(\..+)?$|\.dockerfile$/i.test(name) && !/\.dockerignore$/i.test(name);
const dockerfiles = walk(REPO, isDockerfile);

describe("容器镜像来源:运行时只从本账号的 ECR 拉", () => {
  it("栈代码里没有直接引用镜像仓库的写法", () => {
    const files = ["infra/lib", "infra/bin"].flatMap((d) => walk(join(REPO, d), (n) => n.endsWith(".ts") && !n.endsWith(".d.ts")));
    expect(files.map(rel)).toContain("infra/lib/om-service-stack.ts");
    expect(files.filter((f) => STACK_DIRECT.test(readFileSync(f, "utf8"))).map(rel)).toEqual([]);
  });

  it("各种写法守卫都认得出来(样例)", () => {
    const seen = (re: RegExp, lines: string[]) => lines.filter((l) => re.test(l));
    const images = ["docker.io/library/mysql:8.4", "registry-1.docker.io/library/mysql:8.4", "registry.hub.docker.com/library/mysql", "docker.getcollate.io/openmetadata/server:1.6.1", "ghcr.io/a/b:1"];
    expect(seen(THIRD_PARTY, images)).toEqual(images);
    expect(seen(THIRD_PARTY, ["public.ecr.aws/docker/library/mysql:8.4"])).toEqual([]);
    const pulls = ["docker run --rm mysql:8.4", "docker pull openmetadata/server:1.6.1", "docker image pull mysql", "docker run --privileged tonistiigi/binfmt --install all"];
    expect(seen(PULLS, pulls)).toEqual(pulls);
    expect(seen(PULLS, ["docker pull public.ecr.aws/docker/library/alpine:3.21", "docker version", "docker buildx build ."])).toEqual([]);
    const builders = ["docker buildx create --name multiarch --use", "uses: docker/setup-buildx-action@v3", "uses: docker/setup-qemu-action@v3"];
    expect(seen(NEW_BUILDER, builders)).toEqual(builders);
    expect(seen(NEW_BUILDER, ['docker buildx build --builder "$builder" --platform linux/arm64 .', "docker buildx rm multiarch"])).toEqual([]);
    const stack = ['image: "openmetadata/server:1.6.1",', 'ecs.ContainerImage.fromRegistry("mysql")'];
    expect(seen(STACK_DIRECT, stack)).toEqual(stack);
    expect(seen(STACK_DIRECT, ["image: openMetadataImage(kind),"])).toEqual([]);
    expect(foreignImages("# syntax=docker/dockerfile:1\nFROM node:20 AS a\nFROM a\nCOPY --from=a /x /x\nCOPY --from=0 /x /x\nCOPY --from=busybox /y /y\nRUN --mount=type=bind,from=golang:1,target=/z true"))
      .toEqual(["docker/dockerfile:1", "node:20", "busybox", "golang:1"]);
  });

  it("代码、脚本、模板与流水线里没有第三方镜像仓库的地址,也不直接拉别处的镜像", () => {
    const code = walk(REPO, (n) => /\.(tsx?|jsx?|mjs|cjs|sh|py|ya?ml|json)$/.test(n) || isDockerfile(n));
    // walk 不进点开头的目录,流水线要单独加
    const workflows = walk(join(REPO, ".github"), (n) => /\.ya?ml$/.test(n));
    expect(code.map(rel)).toEqual(expect.arrayContaining(["scripts/deploy-all.sh", "scripts/lib/agentcore-agents.sh", "infra/lib/om-service-stack.ts", "infra/images/openmetadata-server/Dockerfile"]));
    expect(workflows.map(rel)).toContain(".github/workflows/ci.yml");
    const self = "platform/src/lib/__tests__/container-image-source-guard.test.ts";
    const text = [...code, ...workflows].filter((f) => rel(f) !== self).map((f) => [rel(f), readFileSync(f, "utf8")] as const);
    expect(text.filter(([, t]) => THIRD_PARTY.test(t)).map(([f]) => f)).toEqual([]);
    expect(text.filter(([, t]) => PULLS.test(t)).map(([f]) => f)).toEqual([]);
    expect(text.filter(([, t]) => NEW_BUILDER.test(t)).map(([f]) => f)).toEqual([]);
    const elsewhere = /^\s*(?:-\s*)?(?:container|image):\s*["']?(?!public\.ecr\.aws\/)\S|docker:\/\/(?!public\.ecr\.aws\/)/m;
    expect(workflows.filter((f) => elsewhere.test(readFileSync(f, "utf8"))).map(rel)).toEqual([]);
  });

  it("部署与升级脚本在第一次构建之前就改用 Docker 自带的构建器;它不是自带驱动时当场停下", () => {
    const run = (driver: string) => spawnSync("bash", ["-c", [
      'die() { echo "DIE $*"; exit 1; }',
      `docker() { case "$*" in "context inspect"*) echo rootless ;; "buildx inspect rootless") printf 'Name: rootless\\nDriver: ${driver}\\n' ;; *) return 1 ;; esac; }`,
      "source scripts/lib/agentcore-agents.sh",
      'use_builtin_docker_builder; bash -c \'echo "BUILDER=$BUILDX_BUILDER"\'',
    ].join("\n")], { cwd: REPO, encoding: "utf8", env: { ...process.env, BUILDX_BUILDER: "multiarch" } });
    expect(run("docker").stdout).toBe("BUILDER=rootless\n");
    expect(run("docker-container")).toMatchObject({ status: 1, stdout: expect.stringContaining("DIE ") });
    for (const script of ["scripts/deploy-all.sh", "scripts/redeploy-platform.sh"]) {
      const lines = readFileSync(join(REPO, script), "utf8").split("\n").filter((l) => !/^\s*#/.test(l));
      const at = lines.indexOf("use_builtin_docker_builder");
      expect(at, script).toBeGreaterThan(-1);
      expect(at, script).toBeLessThan(lines.findIndex((l) => /\bcdk (deploy|bootstrap)\b/.test(l)));
    }
  });

  it("智能体的生产依赖里没有按架构区分的包(它们在部署机自己的架构上装,再原样复制进 arm64 镜像)", () => {
    for (const agent of ["genbi", "netadvisor", "paramadvisor"]) {
      const lock = JSON.parse(readFileSync(join(REPO, `infra/agent/${agent}/package-lock.json`), "utf8")) as { packages: Record<string, Record<string, unknown>> };
      const shipped = Object.entries(lock.packages).filter(([name, p]) => name && !p.dev && !p.optional && !p.devOptional);
      expect(shipped.length, agent).toBeGreaterThan(50);
      expect(shipped.filter(([, p]) => p.cpu || p.os || p.libc || p.hasInstallScript).map(([name]) => name), agent).toEqual([]);
    }
  });

  it("每个 Dockerfile 的基础镜像都来自 public.ecr.aws", () => {
    // 点名已知的六个:走目录的写法一旦走空,下面的「没有违规」会假绿
    expect(dockerfiles.map(rel).sort()).toEqual(expect.arrayContaining([
      "infra/agent/genbi/Dockerfile",
      "infra/agent/netadvisor/Dockerfile",
      "infra/agent/paramadvisor/Dockerfile",
      "infra/images/openmetadata-ingestion/Dockerfile",
      "infra/images/openmetadata-server/Dockerfile",
      "platform/Dockerfile",
    ]));
    const bad = dockerfiles.flatMap((f) => {
      const images = foreignImages(readFileSync(f, "utf8"));
      if (!images.length) return [`${rel(f)}:没有读到 FROM`];
      return images.filter((i) => !i.startsWith("public.ecr.aws/")).map((i) => `${rel(f)}:${i}`);
    });
    expect(bad).toEqual([]);
  });

  const omLines = (kind: string) => instructions(readFileSync(join(REPO, `infra/images/openmetadata-${kind}/Dockerfile`), "utf8"));

  it("OpenMetadata 服务端与采集镜像是同一个版本", () => {
    const version = (kind: string) => omLines(kind).map((l) => /^ARG OPENMETADATA_VERSION=(\S+)$/.exec(l)?.[1]).filter(Boolean);
    expect(version("server")).toEqual([expect.stringMatching(/^\d+\.\d+\.\d+$/)]);
    expect(version("ingestion")).toEqual(version("server"));
    // 声明了版本不等于用了它:下载地址与安装的包都要取自这个变量
    expect(omLines("server").some((l) => l.startsWith("RUN ") && l.includes("openmetadata-${OPENMETADATA_VERSION}.tar.gz"))).toBe(true);
    expect(omLines("ingestion").some((l) => l.startsWith("RUN ") && l.includes("==${OPENMETADATA_VERSION}.0"))).toBe(true);
  });

  it("OpenMetadata 服务端的发行包先核对散列值再解开,最后以非 root 用户运行", () => {
    const lines = omLines("server");
    expect(lines.filter((l) => /^ARG OPENMETADATA_SHA256=[0-9a-f]{64}$/.test(l))).toHaveLength(1);
    const fetch = lines.filter((l) => /\b(curl|wget) /.test(l));
    expect(fetch).toHaveLength(1);
    // 底座自带的 wget 不认代理设置 ⇒ 只能经代理出网的部署机下载不了,所以钉住 curl
    const at = ["&& curl -fsSL ", '&& echo "${OPENMETADATA_SHA256} ', "| sha256sum -c -", "&& tar "].map((s) => fetch[0].indexOf(s));
    expect(at.every((i) => i >= 0), JSON.stringify(at)).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
    for (const kind of ["server", "ingestion"]) {
      expect(omLines(kind).filter((l) => l.startsWith("USER ")).at(-1)).toBe("USER openmetadata");
    }
    // 入口与缺省命令和官方镜像相同;任务定义只给了启动参数,入口靠镜像自己带
    expect(lines).toContain('ENTRYPOINT ["/bin/bash"]');
    expect(lines).toContain("WORKDIR /opt/openmetadata");
  });

  it("合成出来的 OpenMetadata 模板:镜像都在本账号的 ECR、启动参数没变(模板判据全过,且真的跑了每一条)", () => {
    const r = spawnSync("bash", ["infra/test/om-hardening/test_om_hardening.sh"], { cwd: REPO, encoding: "utf8" });
    const all = `${r.stdout || ""}${r.stderr || ""}`;
    expect(r.status, all.slice(-2000)).toBe(0);
    expect(all).toContain("✅ OM 加固判据全过");
    const ran = [...all.matchAll(/^ {2}ok {2}(.+)$/gm)].map((m) => m[1]);
    const want = [
      "① CloudFront 挂 WAF 且回源带校验头",
      "② ALB 监听器默认 403",
      "② 只有带对回源头的规则才转发",
      "③ 两件密钥都 RETAIN",
      "④ OM 专用 ACL",
      "⑤:OM 库引擎 MySQL 8.4",
      "⑥ 服务端镜像在本账号的 ECR",
      "⑦ 采集任务的镜像都在本账号的 ECR",
    ];
    for (const w of want) expect(ran.some((x) => x.startsWith(w)), `模板判据少跑了这条:${w}`).toBe(true);
    expect(ran).toHaveLength(want.length);
    expect(all).not.toContain("✗");
  }, 180_000);
});
