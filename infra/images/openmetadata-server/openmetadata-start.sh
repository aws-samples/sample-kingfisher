#!/bin/bash
# 启动 OpenMetadata 服务端。容器的启动参数是先迁移数据库、再执行本脚本(见 infra/lib/om-service-stack.ts)。
echo "Starting OpenMetadata Server"
./bin/openmetadata-server-start.sh conf/openmetadata.yaml
