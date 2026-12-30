# GenBI Agent — AgentCore Runtime 容器（必须 linux/arm64，端口 8080，/invocations + /ping）
# 分两段:依赖在部署机自己的架构上装,arm64 那一段只复制文件 ⇒ 部署机不用模拟 arm64,Docker 自带的构建器就够。
# 前提是依赖里没有按架构编译的模块(2026-12-30 核过,两种装法逐字节相同);以后加进来一个,第一段当场失败,不会带着跑不起来的镜像上线。
FROM --platform=$BUILDPLATFORM public.ecr.aws/docker/library/node:20-slim AS deps
WORKDIR /app
# 安全扫描(CVE 扫描「无锁文件」):package-lock.json 入库,npm ci 按锁安装,依赖树可复现、可扫描。
COPY package.json package-lock.json ./
# --omit=optional:@strands-agents/sdk 的可选子树(@tobilu/qmd → node-llama-cpp → simple-git …,本地模型工具)带 7 条 CVE 且运行期不用,不进镜像。
RUN npm ci --omit=dev --omit=optional --no-audit --no-fund \
    && ! find node_modules -name '*.node' | grep .

FROM --platform=linux/arm64 public.ecr.aws/docker/library/node:20-slim
WORKDIR /app
COPY package.json package-lock.json ./
COPY --from=deps /app/node_modules ./node_modules
# @genbi/core 编译产物（prebuild copy 进 core-dist/）：容器大脑复用平台同一份纯逻辑。
COPY core-dist ./core-dist
COPY mcp.js agent.js index.js ./

# 安全扫描(checkov CKV_DOCKER_3):以非 root 的 node 用户运行(镜像自带);代码只读、运行期不落盘。
USER node
# checkov:skip=CKV_DOCKER_2: AgentCore Runtime 用 /ping 探活,不执行镜像 HEALTHCHECK
EXPOSE 8080
CMD ["node", "index.js"]
