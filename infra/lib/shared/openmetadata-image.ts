import * as path from "path";
import * as ecs from "aws-cdk-lib/aws-ecs";
import { Platform } from "aws-cdk-lib/aws-ecr-assets";

/** OpenMetadata 的两个镜像;目录名 = `infra/images/openmetadata-<种类>`。 */
export type OpenMetadataImageKind = "server" | "ingestion";

/**
 * OpenMetadata 容器镜像的唯一出口:从本账号自己的 ECR 拉,不让 ECS 直接去第三方仓库拉。
 *
 * 镜像自己构建(`infra/images/openmetadata-<种类>/Dockerfile`):底座取自 AWS 公共镜像仓库,程序是官方发行包,不用第三方镜像仓库里的镜像;
 * CDK 把它推进引导时建好的资产仓库,之后任务重启、换可用区、扩容都只读本账号的 ECR。
 * 架构写死 linux/amd64:采集与服务端的任务定义都没有声明 CPU 架构,Fargate 缺省就是它。
 */
export function openMetadataImage(kind: OpenMetadataImageKind): ecs.ContainerImage {
  return ecs.ContainerImage.fromAsset(path.join(__dirname, "..", "..", "images", `openmetadata-${kind}`), {
    platform: Platform.LINUX_AMD64,
  });
}
