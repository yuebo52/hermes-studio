ARG BASE_IMAGE=nousresearch/hermes-agent:v1.1.2

# ==========================================
# Stage 1: Build stage
# ==========================================
FROM ${BASE_IMAGE} AS builder
ARG NODE_VERSION=24.15.0
USER root

# 安装构建依赖与系统编译工具
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
    curl \
    ffmpeg \
    make \
    g++ \
    unzip \
    && rm -rf /var/lib/apt/lists/* \
    && apt-get clean

WORKDIR /app

COPY package*.json ./

ENV NODE_OPTIONS=--max-old-space-size=4096 \
    npm_config_registry=https://registry.npmmirror.com \
    npm_config_loglevel=error \
    npm_config_fund=false \
    npm_config_audit=false \
    npm_config_update_notifier=false

# 安装依赖并编译原生模块（兼容 npm 12 默认阻止 lifecycle scripts 的行为）
RUN npm ci --ignore-scripts \
    && npm rebuild node-pty \
    && (node -e "require('node-pty')" 2>/dev/null || ( \
      NODE_GYP="$(find /opt/hermes/tools /usr/local /usr -name node-gyp.js -path '*/bin/node-gyp.js' 2>/dev/null | head -n 1)" \
      && PYTHON_BIN="$(command -v python3 || find /opt/hermes/.venv/bin -name python3 -type f 2>/dev/null | head -n 1)" \
      && test -n "$NODE_GYP" \
      && cd node_modules/node-pty \
      && node "$NODE_GYP" rebuild ${PYTHON_BIN:+--python "$PYTHON_BIN"} \
      && node scripts/post-install.js \
    ))

# 复制源码并构建产物，移除开发依赖与验证 Sharp
COPY . .
RUN npm run build && npm prune --omit=dev
RUN npm run verify:sharp-runtime
RUN node -e "const pty = require('node-pty'); if (typeof pty.spawn !== 'function') process.exit(1)"

# 清理 node_modules 和 dist 中不必要的文档、测试、SourceMap 文件以缩小体积
RUN find node_modules -type f \( -name "*.map" -o -name "*.d.ts" -o -name "*.md" -o -name "LICENSE*" \) -delete \
    && find node_modules -type d \( -name "test" -o -name "tests" -o -name "docs" -o -name "examples" -o -name ".cache" \) -exec rm -rf {} + 2>/dev/null || true \
    && find dist -type f -name "*.map" -delete

# ==========================================
# Stage 2: Production stage (极致精简运行时)
# ==========================================
FROM ${BASE_IMAGE} AS production

ARG FEISHU_PLUGIN_SHA=
ARG FEISHU_PLUGIN_TARBALL_URL=

USER root

# 安装运行时必需的系统工具（如 unzip）并清理 apt 缓存
RUN apt-get update && apt-get install -y --no-install-recommends \
    unzip \
    && rm -rf /var/lib/apt/lists/* \
    && apt-get clean

# 运行时可通过 Web UI 或容器内 npm install -g 按需安装 Claude Code / Codex CLI（持久化在 /home/agent/.hermes-web-ui/coding-agent/npm）

WORKDIR /app

# 从 builder 仅复制生产环境必须的应用产物
COPY --from=builder /app/package.json ./package.json
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/bin ./bin
COPY scripts/bundle-hermes-feishu.py /tmp/bundle-hermes-feishu.py

# 确保运行时 Python 依赖满足最低兼容版本（不降级基础镜像已预装的更新版本），
# 集成官方飞书通道插件（/opt/hermes/plugins/platforms/feishu），并预编译字节码。
RUN if [ -x /opt/hermes/.venv/bin/python ]; then \
      mkdir -p /opt/data/lazy-packages; \
      MISSING_DEPS="$(/opt/hermes/.venv/bin/python -c 'import importlib.metadata as md, re; specs=[("edge-tts","edge-tts>=7.2.7",(7,2,7),None),("lark-oapi","lark-oapi>=1.7.5,<2",(1,7,5),(2,0,0)),("qrcode","qrcode>=7.4.2,<8",(7,4,2),(8,0,0))]; p=lambda s: tuple((list(map(int,re.findall(r"[0-9]+",s.split("-",1)[0].split("+",1)[0])))+[0,0,0])[:3]); out=[]; [out.append(spec) for n,spec,lo,hi in specs if not ((lambda v: v is not None and p(v)>=lo and (hi is None or p(v)<hi))((lambda: (md.version(n)))() if n in {d.metadata.get("Name","").lower().replace("_","-") for d in md.distributions() if d.metadata.get("Name")} else None))]; print(" ".join(out))')"; \
      if [ -n "$MISSING_DEPS" ]; then \
        UV_BIN="$(command -v uv || find /opt/hermes/tools /opt/hermes/bin -maxdepth 2 -name uv -type f 2>/dev/null | head -n 1)"; \
        if [ -n "$UV_BIN" ]; then \
          "$UV_BIN" pip install --python /opt/hermes/.venv/bin/python --no-cache $MISSING_DEPS; \
        elif [ -x /opt/hermes/.venv/bin/pip ]; then \
          /opt/hermes/.venv/bin/pip install --no-cache-dir $MISSING_DEPS; \
        fi; \
      fi; \
      FEISHU_PLUGIN_SHA="$FEISHU_PLUGIN_SHA" FEISHU_PLUGIN_TARBALL_URL="$FEISHU_PLUGIN_TARBALL_URL" \
        /opt/hermes/.venv/bin/python /tmp/bundle-hermes-feishu.py; \
      rm -f /tmp/bundle-hermes-feishu.py; \
      /opt/hermes/.venv/bin/python -m compileall -q /opt/hermes/.venv /opt/hermes/plugins/platforms/feishu /opt/hermes/hermes_cli/left_core_migration/homes.py /app/dist/server/agent-bridge/python >/dev/null 2>&1 || true; \
    fi


ENV NODE_ENV=production
ENV HOME=/home/agent
ENV HERMES_HOME=/home/agent/.hermes
ENV HERMES_WRITE_SAFE_ROOT=/home/agent/.hermes:/opt/data
ENV HERMES_WEB_UI_MANAGED_GATEWAY=1
# Keep runtime-installed coding agent CLIs in the existing Studio data volume.
ENV NPM_CONFIG_PREFIX=/home/agent/.hermes-web-ui/coding-agent/npm
ENV PATH=/home/agent/.hermes-web-ui/coding-agent/npm/bin:/opt/hermes/.venv/bin:$PATH


EXPOSE 6060

# 强制覆盖基础镜像的默认启动脚本，让镜像本身具备独立运行的能力
ENTRYPOINT ["/app/bin/start-studio-all.sh"]
CMD []
