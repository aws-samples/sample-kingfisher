# OpenMetadata 服务端镜像:自己构建,不用任何第三方镜像仓库里的镜像;部署时由 CDK 推进本账号自己的 ECR,ECS 只从那里拉。
# 底座取自 AWS 公共镜像仓库,程序是官方发布页上的发行包,先核对散列值再解开:
#   第三方仓库里的镜像可能被改指、被替换、被删除;发行包的字节一变,散列值就对不上,构建当场失败,不会带着变了的东西上线。
# 构建步骤与官方镜像相同(alpine + bash + JRE 17 + 发行包);2026-12-30 核过:发行包与官方 1.6.1 镜像里的 567 个程序文件逐字节相同。
# 换版本 = 版本号与散列值一起换(先从发布页下载下来,用 `sha256sum` 算),并与 openmetadata-ingestion 保持同一个版本。
# 本目录的内容(含注释)决定镜像在 ECR 里的标签,改一个字升级时 OpenMetadata 就会重启一次。
# checkov:skip=CKV_DOCKER_2: Fargate 不执行镜像 HEALTHCHECK;健康检查在 ALB 目标组
FROM public.ecr.aws/docker/library/alpine:3.21 AS release
ARG OPENMETADATA_VERSION=1.6.1
ARG OPENMETADATA_SHA256=b2db407d3bc0c4bc51e4eb6a1269dfc7be35a1fb86f9aae11e770b5fcc0850db
# 用 curl 而不用底座自带的 wget:那一个不认代理设置,部署机只能经代理出网时下载不下来
RUN apk add --no-cache curl \
    && curl -fsSL --retry 3 -o /tmp/openmetadata.tar.gz \
      "https://github.com/open-metadata/OpenMetadata/releases/download/${OPENMETADATA_VERSION}-release/openmetadata-${OPENMETADATA_VERSION}.tar.gz" \
    && echo "${OPENMETADATA_SHA256}  /tmp/openmetadata.tar.gz" | sha256sum -c - \
    && mkdir -p /opt/openmetadata \
    && tar xzf /tmp/openmetadata.tar.gz -C /opt/openmetadata --strip-components 1

FROM public.ecr.aws/docker/library/alpine:3.21
RUN adduser -D openmetadata \
    && apk upgrade --no-cache \
    && apk add --no-cache bash openjdk17-jre
COPY --from=release --chown=openmetadata:openmetadata /opt/openmetadata /opt/openmetadata
COPY openmetadata-start.sh /openmetadata-start.sh
RUN chmod 755 /openmetadata-start.sh
EXPOSE 8585 8586
USER openmetadata
WORKDIR /opt/openmetadata
ENTRYPOINT ["/bin/bash"]
CMD ["/openmetadata-start.sh"]
