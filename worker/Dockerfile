# One job's container. Build: docker build -t agent-board-worker:latest worker/
FROM node:22-slim
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates ripgrep && rm -rf /var/lib/apt/lists/* \
 && npm install -g @openai/codex \
 && userdel -r node 2>/dev/null; useradd -m -u 1000 -s /bin/bash worker
RUN npm install -g @anthropic-ai/claude-code
ADD https://storage.googleapis.com/antigravity-public/antigravity-cli/1.5.32-6473668667244544/linux-x64/cli_linux_x64.tar.gz /tmp/agy.tgz
RUN echo "f6ad9a71eaedf44327e9923336b5997566d2c42a960871b7dc900b38fd6a8087b37f5d2a69d155ef885292c76de655cd70d0c4c29c9e0f5592bb7f6895125545  /tmp/agy.tgz" | sha512sum -c - && tar xzf /tmp/agy.tgz -C /tmp && install /tmp/antigravity /usr/local/bin/agy && rm /tmp/antigravity /tmp/agy.tgz
COPY entrypoint.sh /usr/local/bin/entrypoint.sh
RUN chmod 755 /usr/local/bin/entrypoint.sh
USER 1000:1000
WORKDIR /work
ENTRYPOINT ["/usr/local/bin/entrypoint.sh"]
