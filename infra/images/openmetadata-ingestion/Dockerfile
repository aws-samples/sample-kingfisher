# OpenMetadata 采集镜像:自己构建,不用任何第三方镜像仓库里的镜像;部署时由 CDK 推进本账号自己的 ECR,ECS 只从那里拉。
# 底座取自 AWS 公共镜像仓库(Python 版本与官方采集镜像相同),采集程序是官方发布在 PyPI 上的包。
# 官方镜像里还带着 Airflow 与几十种用不到的连接器;采集任务只用 Redshift、Glue、S3 三种,所以只装这三种要的依赖。
# 版本必须与服务端(openmetadata-server/Dockerfile)一致,否则两边的元数据结构对不上。
# 依赖不写锁文件:锁住的是发版那一天的旧版本,之后的安全修复就进不来;装完当场把三种连接器各加载一遍,依赖不兼容时构建失败,不会等到采集时才发现。
# checkov:skip=CKV_DOCKER_2: 定时任务跑完即退,没有健康检查可言
FROM public.ecr.aws/docker/library/python:3.10-slim-bookworm
ARG OPENMETADATA_VERSION=1.6.1
# datalake-s3:桶根放了 openmetadata.json 时,S3 采集要打开文件读表结构(csv / json / avro / parquet),靠的是这一组
RUN pip install --no-cache-dir --root-user-action=ignore "openmetadata-ingestion[redshift,glue,datalake-s3]==${OPENMETADATA_VERSION}.0" \
    && metadata --version \
    && python3 -c "import metadata.ingestion.source.database.redshift.metadata, metadata.ingestion.source.database.glue.metadata, metadata.ingestion.source.storage.s3.metadata" \
    && python3 -c "import pandas, pyarrow.parquet, avro.datafile, s3fs"
RUN useradd --create-home openmetadata
USER openmetadata
WORKDIR /home/openmetadata
