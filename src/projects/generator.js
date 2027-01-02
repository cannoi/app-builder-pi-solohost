import fs from 'node:fs/promises';
import path from 'node:path';
import { writeSafeFile, copyDir, ensureDir, listFiles } from '../utils/fsx.js';
import { safeSlug } from '../utils/ids.js';
import { invalidateProjectIndex } from '../services/project-index.js';
import { renderTemplateText, checkSyntaxFiles, sanitizedVars } from '../templates/render.js';
import { normalizeClassifiedDomain } from '../quality/domain-classifier.js';
import { agentLifecycleHooks } from '../agent/lifecycle-hooks.js';

export function localAnalysis(idea) {
  const text = String(idea || '').trim();
  const domain = detectDomain(text);
  const name = guessName(text, domain);
  const features = guessFeatures(text, domain);
  const primaryAction = guessPrimaryAction(text, domain, features);
  const entities = guessEntities(text, domain);
  return {
    name,
    slug: safeSlug(name),
    summary: text.slice(0, 320) || `${name} — small SoloHost app`,
    domain,
    domainSource: 'local-fallback',
    primary_job: features[0] ? `Help the user: ${features[0]}` : `Help the user complete the main task in ${name}`,
    primary_action: primaryAction,
    target_users: guessUsers(domain),
    core_features: features,
    optional_features: guessOptional(domain),
    entities,
    recommended_stack: {
      language: 'javascript',
      runtime: 'node',
      framework: 'express',
      database: 'sqlite',
      frontend: 'static-html',
    },
    risks: domainRisks(domain),
    questions: [],
    estimated_complexity: text.length > 280 || features.length >= 5 ? 'medium' : 'low',
    source: 'local-defaults',
  };
}

/**
 * Normalize an AI or local analysis so downstream plan+codegen never see a hollow shell.
 */
export function normalizeAnalysis(idea, analysis = {}) {
  const base = localAnalysis(idea);
  const a = analysis && typeof analysis === 'object' ? { ...analysis } : {};
  const features = Array.isArray(a.core_features)
    ? a.core_features.map((f) => String(f || '').trim()).filter(Boolean)
    : [];
  const genericOnly = features.length > 0 && features.every((f) =>
    /^(home\s*page|health\s*check|dashboard|settings|login|dark\s*mode)$/i.test(f));
  if (!features.length || genericOnly) a.core_features = base.core_features;
  else a.core_features = features.slice(0, 8);
  if (!String(a.name || '').trim() || /^hello\s*ai\s*app$/i.test(a.name)) a.name = base.name;
  if (!String(a.slug || '').trim()) a.slug = safeSlug(a.name || base.name);
  if (!String(a.summary || '').trim() || a.summary.length < 24) a.summary = base.summary;
  const aiDom = normalizeClassifiedDomain(a.domain);
  if (aiDom) {
    a.domain = aiDom;
    if (!a.domainSource) a.domainSource = 'ai';
  } else {
    a.domain = base.domain;
    a.domainSource = 'local-fallback';
  }
  if (!String(a.primary_job || '').trim()) a.primary_job = base.primary_job;
  if (!String(a.primary_action || '').trim()) a.primary_action = base.primary_action;
  if (!Array.isArray(a.target_users) || !a.target_users.length) a.target_users = base.target_users;
  if (!Array.isArray(a.optional_features)) a.optional_features = base.optional_features;
  if (!Array.isArray(a.entities) || !a.entities.length) a.entities = base.entities;
  if (!a.recommended_stack || typeof a.recommended_stack !== 'object') a.recommended_stack = base.recommended_stack;
  if (!Array.isArray(a.risks)) a.risks = base.risks;
  if (!Array.isArray(a.questions)) a.questions = [];
  if (!a.estimated_complexity) a.estimated_complexity = base.estimated_complexity;
  if (!a.source) a.source = analysis?.source || 'normalized';
  a.normalized = true;
  return a;
}

export function localPlan(idea, analysis) {
  const features = (analysis.core_features || []).map((f) => ({ name: f, included: true, why: 'Requested or implied by the idea' }));
  const primary = features[0]?.name || 'the main task';
  return {
    name: analysis.name,
    summary: analysis.summary,
    user_flow: [
      'Open the app and understand the purpose',
      'Use the main action',
      'See results or an empty state',
      'Check health',
    ],
    screens: [
      { id: 'home', title: `${analysis.name} home`, purpose: 'Explain the app and start the main task' },
      { id: 'main', title: 'Main task', purpose: primary },
      { id: 'list', title: 'Results', purpose: 'Show saved items and empty/error states' },
    ],
    user_stories: [
      'As a user, I can understand the app from the home screen.',
      `As a user, I can complete: ${primary}.`,
      'As a user, I can see results and recover from empty or error states.',
    ],
    acceptance_checks: [
      'Health endpoint responds OK',
      'Home screen shows more than the app name',
      'Primary action is available in the UI',
      'Empty or error state is visible without data',
    ],
    features,
    architecture: {
      style: 'single-container',
      components: ['web-ui', 'api', 'sqlite'],
    },
    data_model: [{ entity: 'item', fields: ['id', 'title', 'created_at', 'status'] }],
    security_model: [
      'No secrets in source',
      'Listen on 0.0.0.0:8080 inside the container',
      'Validate input',
    ],
    testing_strategy: ['Health check', 'Basic HTTP test', 'Secret scan'],
    deployment_strategy: ['Docker Compose on SoloHost', 'Persistent volume for data'],
    decisions: [{
      decision: 'SQLite + Express',
      why: 'Small app, simple deployment, no extra database server.',
      alternatives: ['PostgreSQL', 'static-only'],
      risk: 'low',
      cost: 'low',
    }],
    complexity: analysis.estimated_complexity,
    source: 'local-defaults',
  };
}

export async function writeGithubWorkflow(root, project = {}) {
  const version = String(project.version || '0.1.0').replace(/[^0-9A-Za-z._-]/g, '-');
  const listenPort = Number(project.listenPort || 0);
  const yml = `name: Build SoloHost image

on:
  push:
  workflow_dispatch:

permissions:
  contents: read
  packages: write

jobs:
  docker:
    runs-on: ubuntu-latest
    permissions:
      contents: read
      packages: write
    steps:
      - name: Checkout
        uses: actions/checkout@v6

      - name: Log in to GHCR
        uses: docker/login-action@v3
        with:
          registry: ghcr.io
          username: \${{ github.actor }}
          password: \${{ secrets.GITHUB_TOKEN }}

      - name: Docker metadata
        uses: docker/metadata-action@v5
        id: meta
        with:
          images: ghcr.io/\${{ github.repository }}
          tags: |
            type=raw,value=latest
            type=raw,value=${version}
            type=raw,value=\${{ github.sha }}
            type=ref,event=tag
            type=sha,prefix=

      - name: Build image
        uses: docker/build-push-action@v6
        with:
          context: .
          load: true
          tags: \${{ steps.meta.outputs.tags }}
          labels: \${{ steps.meta.outputs.labels }}

      - name: Smoke test image
        shell: bash
        run: |
          set -euo pipefail
          REPO="ghcr.io/\${{ github.repository }}"
          REPO="\${REPO,,}"
          IMAGE="$REPO:\${{ github.sha }}"
          if ! docker image inspect "$IMAGE" >/dev/null 2>&1; then
            echo "Expected immutable release image tag was not found locally: $IMAGE"
            docker images
            exit 1
          fi
          echo "Smoke-testing the exact release image: $IMAGE"
          # Do not assume port 8080. Many valid apps listen on 3000/4173/5173/etc.
          # Prefer image EXPOSE values, then probe a small universal web-port set.
          mapfile -t EXPOSED < <(docker image inspect "\${IMAGE}" --format '{{range $p, $_ := .Config.ExposedPorts}}{{println $p}}{{end}}' 2>/dev/null | sed -E 's#/.*$##' | sed '/^$/d' | sort -u)
          COMMON=(${listenPort ? `${listenPort} ` : ''}3000 3001 4173 5000 5173 6080 8000 8080 8081 8501)
          PORTS=()
          add_port() {
            local p="$1"
            [[ "$p" =~ ^[0-9]+$ ]] || return 0
            local existing
            for existing in "\${PORTS[@]}"; do [[ "$existing" == "$p" ]] && return 0; done
            PORTS+=("$p")
          }
          for p in "\${EXPOSED[@]}"; do add_port "$p"; done
          for p in "\${COMMON[@]}"; do add_port "$p"; done
          if [[ "\${#PORTS[@]}" -eq 0 ]]; then PORTS=(8080); fi
          if [[ "\${#PORTS[@]}" -gt 10 ]]; then PORTS=("\${PORTS[@]:0:10}"); fi

          RUN_ARGS=()
          i=0
          for p in "\${PORTS[@]}"; do
            RUN_ARGS+=( -p "127.0.0.1:$((18080+i)):$p" )
            i=$((i+1))
          done
          echo "Smoke-testing the image with its declared default runtime user."
          cleanup_smoke() {
            docker logs paf-smoke 2>/dev/null || true
            docker rm -f paf-smoke >/dev/null 2>&1 || true
          }
          trap cleanup_smoke EXIT
          docker run -d --name paf-smoke -e NODE_ENV=production -e PORT="\${PORTS[0]}" "\${RUN_ARGS[@]}" "\${IMAGE}" >/dev/null

          for i in {1..45}; do
            j=0
            for p in "\${PORTS[@]}"; do
              host_port=$((18080+j))
              if curl -fsS --max-time 3 "http://127.0.0.1:\${host_port}/health" >/dev/null 2>&1 || curl -fsS --max-time 3 "http://127.0.0.1:\${host_port}/" >/dev/null 2>&1; then
                echo "Smoke test passed on container port \${p}."
                exit 0
              fi
              j=$((j+1))
            done
            if ! docker inspect -f '{{.State.Running}}' paf-smoke 2>/dev/null | grep -q true; then
              echo 'Container exited before smoke test passed.'
              docker logs paf-smoke 2>/dev/null || true
              exit 1
            fi
            sleep 2
          done
          echo 'Container did not become reachable on any detected/common web port within 90 seconds.'
          docker logs paf-smoke 2>/dev/null || true
          exit 1

      - name: Push tested image
        shell: bash
        run: |
          set -euo pipefail
          while IFS= read -r tag; do
            [[ -n "$tag" ]] || continue
            echo "Pushing tested image: $tag"
            docker image push "$tag"
          done <<< "\${{ steps.meta.outputs.tags }}"
`;

  await writeSafeFile(root, '.github/workflows/docker.yml', yml);
  await writeSafeFile(root, '.dockerignore', 'node_modules\n.git\nprojects/\nsolohost\n*.zip\n.env\n.env.*\nartifacts\ndata\n.venv\ncoverage\n__MACOSX\n*.log\n');
  invalidateProjectIndex(root);
  return ['.github/workflows/docker.yml'];
}

export async function writeGeneratedFiles(root, files) {
  const written = [];
  for (const file of files || []) {
    if (!file?.path) continue;
    const text = String(file.content ?? '');
    const bytes = Buffer.byteLength(text, 'utf8');
    await agentLifecycleHooks.emit('file:before_write', { path: file.path, tool: 'write_generated_files', sourceDir: root, bytes }).catch(() => {});
    await writeSafeFile(root, file.path, text);
    written.push(file.path);
    await agentLifecycleHooks.emit('file:after_write', { path: file.path, tool: 'write_generated_files', sourceDir: root, bytes, changed: true }).catch(() => {});
  }
  if (written.length) invalidateProjectIndex(root);
  return written;
}

export async function scaffoldFromTemplate(templatesDir, dest, vars) {
  const src = path.join(templatesDir, 'hello-ai-app');
  await ensureDir(dest);
  await copyDir(src, dest);
  const files = await listFiles(dest);
  for (const rel of files) {
    const full = path.join(dest, rel);
    let text = await fs.readFile(full, 'utf8').catch(() => null);
    if (text == null) continue;
    // v1.25: context-aware escaping (HTML / JS string / JSON) so an idea like "user's phone" can never break syntax.
    text = renderTemplateText(text, rel, {
      APP_NAME: vars.name, APP_SLUG: vars.slug, APP_SUMMARY: vars.summary || vars.idea || '', APP_IDEA: vars.idea || '',
    });
    await fs.writeFile(full, text);
  }
  const syntaxErrors = await checkSyntaxFiles(dest, files);
  if (syntaxErrors.length) {
    const safe = sanitizedVars({ APP_NAME: vars.name, APP_SLUG: vars.slug, APP_SUMMARY: vars.summary || vars.idea || '', APP_IDEA: vars.idea || '' });
    const src0 = path.join(templatesDir, 'hello-ai-app');
    for (const e of syntaxErrors) {
      const orig = await fs.readFile(path.join(src0, e.file), 'utf8').catch(() => null);
      if (orig != null) await fs.writeFile(path.join(dest, e.file), renderTemplateText(orig, e.file, safe));
    }
  }
  invalidateProjectIndex(dest);
  return files;
}

function detectDomain(idea) {
  const s = String(idea || '').toLowerCase();
  const rules = [
    ['commerce', /shop|store|bán|ban hang|bán hàng|ecommerce|cart|checkout|sản phẩm|san pham|order|đơn hàng|don hang|pos|quán|quan cafe|menu món|trà sữa|tra sua|boba|coffee/],
    ['social', /social|cộng đồng|cong dong|follow|feed|bạn bè|ban be|chat nhóm|forum|community/],
    ['productivity', /task|todo|việc|viec|note|ghi chú|ghi chu|kanban|project|nhắc việc|reminder|calendar|lịch/],
    ['education', /học|hoc|course|bài|bai giang|quiz|flashcard|student|giáo|giao duc|train/],
    ['finance', /money|ví|vi tiền|wallet|budget|chi tiêu|chi tieu|invoice|kế toán|ke toan|loan|lãi/],
    ['health', /health|sức khỏe|suc khoe|fitness|calo|workout|y tế|medical|thuốc|thuoc/],
    ['media', /video|music|nhạc|nhac|stream|podcast|gallery|ảnh|anh|photo/],
    ['games', /game|trò chơi|tro choi|puzzle|score|leaderboard|xp/],
    ['ops', /monitor|node|server|alert|uptime|log|devops|pi node|dashboard ops|cảnh báo|canh bao/],
    ['cms', /blog|cms|article|bài viết|bai viet|publish|tin tức|tin tuc/],
  ];
  for (const [id, re] of rules) {
    if (re.test(s)) return id;
  }
  return 'utility';
}

function guessName(idea, domain = 'utility') {
  let cleaned = String(idea || '').trim();
  while (/^(?:ok|đồng\s*ý|dong\s*y|yes|sure|được|duoc|chấp\s*nhận|chap\s*nhan|xác\s*nhận|xac\s*nhan|đồng|dong|duyet|duyệt)[,\s.:!-]+/i.test(cleaned)) {
    cleaned = cleaned.replace(/^(?:ok|đồng\s*ý|dong\s*y|yes|sure|được|duoc|chấp\s*nhận|chap\s*nhan|xác\s*nhận|xac\s*nhan|đồng|dong|duyet|duyệt)[,\s.:!-]+/i, '').trim();
  }
  const quoted = cleaned.match(/[«"']([^«"']{3,40})[»"']/);
  if (quoted) return quoted[1].trim().slice(0, 48);
  cleaned = cleaned.replace(/['".,!?]/g, ' ').replace(/\s+/g, ' ').trim();
  const stop = new Set(['một', 'ứng', 'dụng', 'app', 'cho', 'với', 'các', 'the', 'and', 'for', 'with', 'that', 'this', 'from', 'make', 'build', 'create', 'tạo', 'xây', 'dung', 'muốn', 'muon', 'cần', 'can', 'help', 'please', 'ok', 'đồng', 'dong', 'ý', 'y', 'yes', 'sure', 'được', 'duoc']);
  const words = cleaned.split(/\s+/).filter((w) => w.length > 1 && !stop.has(w.toLowerCase())).slice(0, 6);
  if (words.length >= 2) {
    const joined = words.map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');
    if (joined.length <= 48) return joined;
    const trimmed = joined.slice(0, 48).replace(/\s+\S*$/, '').trim();
    return trimmed || joined.slice(0, 48);
  }
  const fallback = {
    commerce: 'Shop Manager',
    social: 'Community Hub',
    productivity: 'Task Board',
    education: 'Study Helper',
    finance: 'Budget Tracker',
    health: 'Health Log',
    media: 'Media Shelf',
    games: 'Mini Game',
    ops: 'Ops Monitor',
    cms: 'Simple CMS',
    utility: 'SoloHost App',
  };
  return fallback[domain] || 'SoloHost App';
}

function guessFeatures(idea, domain = 'utility') {
  const s = String(idea || '').toLowerCase();
  const byDomain = {
    commerce: ['Danh sách sản phẩm', 'Thêm / sửa món hoặc sản phẩm', 'Tạo đơn hàng nhanh', 'Xem doanh thu trong ngày'],
    social: ['Bảng tin thành viên', 'Đăng bài ngắn', 'Bình luận', 'Danh sách thành viên'],
    productivity: ['Danh sách việc cần làm', 'Thêm việc và hạn', 'Đánh dấu hoàn thành', 'Lọc theo trạng thái'],
    education: ['Danh sách bài học', 'Thẻ ôn tập', 'Theo dõi tiến độ', 'Kiểm tra nhanh'],
    finance: ['Ghi thu chi', 'Phân loại giao dịch', 'Tổng hợp theo tháng', 'Ngân sách còn lại'],
    health: ['Nhật ký hoạt động', 'Ghi chỉ số', 'Xem lịch sử', 'Nhắc nhẹ mục tiêu'],
    media: ['Thư viện nội dung', 'Thêm liên kết / file', 'Phát hoặc xem nhanh', 'Sưu tập yêu thích'],
    games: ['Màn chơi chính', 'Tính điểm', 'Chơi lại', 'Bảng xếp hạng local'],
    ops: ['Bảng trạng thái node/dịch vụ', 'Thêm endpoint kiểm tra', 'Cảnh báo khi lỗi', 'Lịch sử sự cố'],
    cms: ['Danh sách bài', 'Soạn / sửa bài', 'Xuất bản', 'Xem bản nháp'],
    utility: ['Màn hình chính theo ý tưởng', 'Hành động chính của người dùng', 'Lưu và xem lại kết quả', 'Trạng thái trống / lỗi rõ ràng'],
  };
  const feats = [...(byDomain[domain] || byDomain.utility)];
  if (/pi\b|gcv|pioneer/i.test(s)) feats.push('Hiển thị số dư / trạng thái Pi (placeholder an toàn)');
  if (/chat|nhắn|nhan tin|message/i.test(s)) feats.unshift('Hộp tin nhắn');
  if (/bán hàng|ban hang|pos|order/i.test(s)) feats.unshift('Bán hàng tại quầy');
  const seen = new Set();
  return feats.filter((f) => {
    const k = f.toLowerCase();
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  }).slice(0, 6);
}

function guessPrimaryAction(idea, domain, features) {
  if (features?.[0]) {
    const f = String(features[0]);
    if (/thêm|add|tạo|create|ghi|đăng|ban|bán/i.test(f)) return f;
  }
  const map = {
    commerce: 'Thêm sản phẩm hoặc tạo đơn',
    social: 'Đăng bài mới',
    productivity: 'Thêm việc mới',
    education: 'Bắt đầu ôn tập',
    finance: 'Ghi giao dịch',
    health: 'Ghi nhật ký',
    media: 'Thêm nội dung',
    games: 'Bắt đầu chơi',
    ops: 'Chạy kiểm tra sức khỏe',
    cms: 'Viết bài mới',
    utility: 'Thực hiện hành động chính',
  };
  return map[domain] || map.utility;
}

function guessEntities(idea, domain) {
  const map = {
    commerce: [{ name: 'product', fields: ['id', 'name', 'price', 'stock', 'created_at'] }, { name: 'order', fields: ['id', 'total', 'status', 'created_at'] }],
    social: [{ name: 'post', fields: ['id', 'author', 'body', 'created_at'] }],
    productivity: [{ name: 'task', fields: ['id', 'title', 'status', 'due_at', 'created_at'] }],
    education: [{ name: 'lesson', fields: ['id', 'title', 'progress', 'created_at'] }],
    finance: [{ name: 'transaction', fields: ['id', 'amount', 'category', 'note', 'created_at'] }],
    health: [{ name: 'entry', fields: ['id', 'metric', 'value', 'note', 'created_at'] }],
    media: [{ name: 'item', fields: ['id', 'title', 'url', 'created_at'] }],
    games: [{ name: 'score', fields: ['id', 'player', 'points', 'created_at'] }],
    ops: [{ name: 'target', fields: ['id', 'name', 'url', 'status', 'checked_at'] }],
    cms: [{ name: 'article', fields: ['id', 'title', 'body', 'status', 'created_at'] }],
    utility: [{ name: 'record', fields: ['id', 'title', 'data', 'created_at'] }],
  };
  return map[domain] || map.utility;
}

function guessUsers(domain) {
  const map = {
    commerce: ['Chủ quán / shop', 'Nhân viên bán hàng'],
    social: ['Thành viên cộng đồng', 'Điều phối viên'],
    productivity: ['Cá nhân bận rộn', 'Nhóm nhỏ'],
    education: ['Học viên', 'Người tự học'],
    finance: ['Cá nhân quản lý chi tiêu'],
    health: ['Người theo dõi sức khỏe cá nhân'],
    media: ['Người sưu tầm nội dung'],
    games: ['Người chơi'],
    ops: ['Người vận hành node / dịch vụ'],
    cms: ['Người viết nội dung'],
    utility: ['Người dùng SoloHost', 'Pi Pioneers'],
  };
  return map[domain] || map.utility;
}

function guessOptional() {
  return ['Chế độ tối', 'Xuất dữ liệu CSV'];
}

function domainRisks(domain) {
  if (domain === 'finance' || domain === 'commerce') return ['Không lưu bí mật thanh toán trong source', 'Xác thực input số tiền / giá'];
  if (domain === 'ops') return ['Không để lộ token giám sát', 'Timeout khi endpoint chết'];
  return ['Không đặt secrets trong source', 'Validate input người dùng'];
}
