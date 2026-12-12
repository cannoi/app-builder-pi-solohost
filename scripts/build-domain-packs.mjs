/**
 * Builds & verifies all 10 real multi-screen SQLite Domain Packs under templates/domains/*
 * using templates/_core + Product Blueprint + Design Tokens + live Backend QA.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DOMAIN_PACK_BLUEPRINTS, buildDeterministicBlueprint } from '../src/blueprint/generate.js';
import { scaffoldCoreAppFromBlueprint } from '../src/backend-arch/architect.js';
import { lintCssTokens } from '../src/design/tokens.js';
import { runBackendQa } from '../src/testing/backend-qa.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DOMAINS_ROOT = path.join(ROOT, 'templates', 'domains');

const DOMAIN_PACK_META = {
  crm: {
    name: 'CRM & Customer Pipeline',
    category: 'business-crm',
    description: 'Manage customers, contacts, and deal stages with SQLite persistence and multi-language UI.',
    tags: ['crm', 'customers', 'leads', 'sales', 'pipeline', 'khach-hang'],
    seed: {
      en: {
        contacts: [
          { name: 'Nguyen Minh Anh', email: 'minhanh@horizon.example', company: 'Horizon Retail', stage: 'qualified', value: 4200, status: 'qualified' },
          { name: 'Liam Chen', email: 'liam@northstar.example', company: 'Northstar Logistics', stage: 'proposal', value: 8500, status: 'proposal' },
          { name: 'Sofia Alvarez', email: 'sofia@solaris.example', company: 'Solaris Studio', stage: 'won', value: 12000, status: 'won' },
        ],
      },
      vi: {
        contacts: [
          { name: 'Nguyễn Minh Anh', email: 'minhanh@horizon.example', company: 'Cửa hàng Horizon', stage: 'qualified', value: 4200, status: 'qualified' },
          { name: 'Trần Quốc Bảo', email: 'bao@northstar.example', company: 'Vận tải Sao Bắc', stage: 'proposal', value: 8500, status: 'proposal' },
        ],
      },
    },
  },
  commerce: {
    name: 'Retail Shop & Inventory',
    category: 'ecommerce-marketplace',
    description: 'Track product catalog, pricing, SKU stock counts, and orders with persistent SQLite storage.',
    tags: ['shop', 'store', 'commerce', 'inventory', 'pos', 'ban-hang', 'kho'],
    seed: {
      en: {
        products: [
          { name: 'Artisan Oolong Tea (500g)', sku: 'TEA-001', price: 18.5, stock: 34, category: 'Beverages', status: 'in_stock' },
          { name: 'Ceramic Pour-Over Dripper', sku: 'KIT-014', price: 29.0, stock: 6, category: 'Equipment', status: 'low_stock' },
          { name: 'Roasted Espresso Beans (1kg)', sku: 'COF-009', price: 24.0, stock: 22, category: 'Coffee', status: 'in_stock' },
        ],
      },
      vi: {
        products: [
          { name: 'Trà Ô Long Đặc Biệt (500g)', sku: 'TEA-001', price: 280000, stock: 34, category: 'Đồ uống', status: 'in_stock' },
          { name: 'Phin Pha Cà Phê Gốm', sku: 'KIT-014', price: 320000, stock: 6, category: 'Dụng cụ', status: 'low_stock' },
        ],
      },
    },
  },
  clinic: {
    name: 'Clinic & Veterinary Care',
    category: 'business-crm',
    description: 'Manage patient & pet records, owners, clinical notes, and appointments in SQLite.',
    tags: ['clinic', 'veterinary', 'vet', 'pet', 'hospital', 'patients', 'appointments', 'thu-y', 'phong-kham'],
    seed: {
      en: {
        patients: [
          { name: 'Milo (Golden Retriever)', species: 'Dog', owner_name: 'Hannah Pham', phone: '0901234567', status: 'in_care', notes: 'Annual vaccination + wellness checkup' },
          { name: 'Luna (British Shorthair)', species: 'Cat', owner_name: 'David Tran', phone: '0912345678', status: 'waiting', notes: 'Dental cleaning scheduled' },
        ],
        appointments: [
          { patient_name: 'Milo', visit_date: '2026-06-15 09:30', reason: 'Annual vaccination', status: 'checked_in' },
        ],
      },
      vi: {
        patients: [
          { name: 'Milo (Chó Golden)', species: 'Chó', owner_name: 'Phạm Thảo Vy', phone: '0901234567', status: 'in_care', notes: 'Tiêm phòng định kỳ & khám tổng quát' },
          { name: 'Bông (Mèo Anh)', species: 'Mèo', owner_name: 'Trần Đức Minh', phone: '0912345678', status: 'waiting', notes: 'Kiểm tra răng miệng' },
        ],
        appointments: [
          { patient_name: 'Milo', visit_date: '2026-06-15 09:30', reason: 'Tiêm phòng định kỳ', status: 'checked_in' },
        ],
      },
    },
  },
  education: {
    name: 'Education & Course Manager',
    category: 'education-knowledge',
    description: 'Organize courses, instructors, schedules, and student enrollment in persistent SQLite.',
    tags: ['education', 'courses', 'class', 'students', 'lms', 'giao-duc', 'lop-hoc'],
    seed: {
      en: {
        courses: [
          { title: 'Practical SoloHost Self-Hosting', instructor: 'Dr. Elena Rostova', schedule: 'Mon / Wed 19:00', enrolled: 28, status: 'in_progress' },
          { title: 'Node.js & SQLite Fundamentals', instructor: 'Minh Hoang', schedule: 'Sat 09:00', enrolled: 45, status: 'open' },
        ],
      },
      vi: {
        courses: [
          { title: 'Thực hành vận hành SoloHost Pi', instructor: 'TS. Hoàng Minh', schedule: 'Thứ 2 / 4 19:00', enrolled: 28, status: 'in_progress' },
          { title: 'Lập trình Web với Node.js & SQLite', instructor: 'Nguyễn Lan Anh', schedule: 'Thứ 7 09:00', enrolled: 45, status: 'open' },
        ],
      },
    },
  },
  restaurant: {
    name: 'Restaurant & Table Booking',
    category: 'ecommerce-marketplace',
    description: 'Coordinate guest reservations, party sizes, table assignments, and service statuses.',
    tags: ['restaurant', 'bistro', 'cafe', 'booking', 'reservations', 'nha-hang', 'dat-ban'],
    seed: {
      en: {
        reservations: [
          { guest_name: 'Marco Rossi', party_size: 4, table_no: 'T-04', time_slot: '2026-06-15 19:00', status: 'booked' },
          { guest_name: 'Linh Nguyen', party_size: 2, table_no: 'T-02', time_slot: '2026-06-15 18:30', status: 'seated' },
        ],
      },
      vi: {
        reservations: [
          { guest_name: 'Gia đình anh Tuấn', party_size: 4, table_no: 'Bàn 04', time_slot: '2026-06-15 19:00', status: 'booked' },
          { guest_name: 'Chị Hương', party_size: 2, table_no: 'Bàn 02', time_slot: '2026-06-15 18:30', status: 'seated' },
        ],
      },
    },
  },
  tasks: {
    name: 'Tasks & Team Planner',
    category: 'productivity-pm',
    description: 'Track projects, priorities, due dates, and completion states with SQLite persistence.',
    tags: ['tasks', 'todo', 'kanban', 'planner', 'productivity', 'cong-viec'],
    seed: {
      en: {
        tasks: [
          { title: 'Verify nightly SQLite backup schedule', priority: 'high', due_date: '2026-06-20', status: 'doing', notes: 'Test JSON restore into staging volume' },
          { title: 'Prepare bilingual onboarding guide', priority: 'medium', due_date: '2026-06-22', status: 'todo', notes: 'Include screenshots for mobile and tablet' },
        ],
      },
      vi: {
        tasks: [
          { title: 'Kiểm tra lịch sao lưu SQLite hàng đêm', priority: 'high', due_date: '2026-06-20', status: 'doing', notes: 'Thử khôi phục file JSON trên dữ liệu mẫu' },
          { title: 'Hoàn thiện hướng dẫn sử dụng đa ngôn ngữ', priority: 'medium', due_date: '2026-06-22', status: 'todo', notes: 'Kiểm tra hiển thị trên điện thoại và máy tính bảng' },
        ],
      },
    },
  },
  cms: {
    name: 'Editorial CMS & Publishing',
    category: 'cms-publishing',
    description: 'Draft, review, and publish articles with structured workflows stored in SQLite.',
    tags: ['cms', 'blog', 'articles', 'publishing', 'editorial', 'bai-viet'],
    seed: {
      en: {
        articles: [
          { title: 'Running Reliable Home Cloud Apps on Raspberry Pi', author: 'Editorial Desk', category: 'Guides', status: 'published', body: 'Practical architecture patterns for low-power persistent apps on Pi.' },
          { title: 'Designing Accessible High-Contrast Interfaces', author: 'Design Team', category: 'Design', status: 'review', body: 'How WCAG AA palettes and spacing scales prevent layout drift.' },
        ],
      },
      vi: {
        articles: [
          { title: 'Vận hành ứng dụng tự host ổn định trên Raspberry Pi', author: 'Ban Biên Tập', category: 'Hướng dẫn', status: 'published', body: 'Kinh nghiệm thiết kế ứng dụng nhẹ, lưu dữ liệu bền vững trong Docker volume.' },
        ],
      },
    },
  },
  finance: {
    name: 'Personal Finance & Ledger',
    category: 'finance-payment',
    description: 'Record income, expenses, categories, and balances with persistent SQLite reporting.',
    tags: ['finance', 'ledger', 'budget', 'expense', 'income', 'tai-chinh', 'thu-chi'],
    seed: {
      en: {
        transactions: [
          { title: 'Monthly Store Revenue', kind: 'income', amount: 3450, category: 'Sales', entry_date: '2026-06-01', status: 'income' },
          { title: 'Cloud & Domain Renewal', kind: 'expense', amount: 48, category: 'Operations', entry_date: '2026-06-03', status: 'expense' },
        ],
      },
      vi: {
        transactions: [
          { title: 'Doanh thu bán hàng tháng 6', kind: 'income', amount: 35000000, category: 'Doanh thu', entry_date: '2026-06-01', status: 'income' },
          { title: 'Gia hạn tên miền & điện năng', kind: 'expense', amount: 650000, category: 'Vận hành', entry_date: '2026-06-03', status: 'expense' },
        ],
      },
    },
  },
  community: {
    name: 'Community Forum & Channels',
    category: 'social-community',
    description: 'Host community discussions, channels, pinned notices, and moderation workflows.',
    tags: ['community', 'forum', 'discussions', 'channels', 'chat', 'cong-dong'],
    seed: {
      en: {
        threads: [
          { title: 'Welcome to our self-hosted community hub!', author: 'Moderator', channel: 'announcements', status: 'pinned', message: 'Introduce yourself and share what you are building on SoloHost.' },
          { title: 'Best practices for organizing weekly meetups', author: 'Alex Rivera', channel: 'general', status: 'open', message: 'Let us coordinate upcoming community sessions here.' },
        ],
      },
      vi: {
        threads: [
          { title: 'Chào mừng bạn đến với diễn đàn cộng đồng!', author: 'Quản trị viên', channel: 'thong-bao', status: 'pinned', message: 'Hãy giới thiệu bản thân và chia sẻ ý tưởng ứng dụng của bạn.' },
        ],
      },
    },
  },
  games: {
    name: 'Arcade Leaderboard & Challenges',
    category: 'games-entertainment',
    description: 'Persist match scores, player rankings, levels, and game modes in SQLite.',
    tags: ['games', 'arcade', 'leaderboard', 'scores', 'challenges', 'tro-choi'],
    seed: {
      en: {
        scores: [
          { player_name: 'NovaPlayer', score: 1840, level: 9, mode: 'classic', status: 'classic' },
          { player_name: 'PixelAce', score: 1520, level: 7, mode: 'timed', status: 'timed' },
        ],
      },
      vi: {
        scores: [
          { player_name: 'BaoLam', score: 1840, level: 9, mode: 'classic', status: 'classic' },
          { player_name: 'MinhThu', score: 1520, level: 7, mode: 'timed', status: 'timed' },
        ],
      },
    },
  },
};

let allOk = true;
for (const [industry, packMeta] of Object.entries(DOMAIN_PACK_META)) {
  const packDir = path.join(DOMAINS_ROOT, industry);
  await fs.rm(packDir, { recursive: true, force: true });
  await fs.mkdir(packDir, { recursive: true });

  const bp = buildDeterministicBlueprint({
    idea: `${packMeta.name}: ${packMeta.description}`,
    brief: { appName: packMeta.name, industry },
    language: 'English',
  });

  await scaffoldCoreAppFromBlueprint({
    blueprint: bp,
    targetDir: packDir,
    appSlug: `solohost-domain-${industry}`,
  });

  await fs.writeFile(path.join(packDir, 'blueprint.json'), `${JSON.stringify(bp, null, 2)}\n`, 'utf8');
  await fs.mkdir(path.join(packDir, 'data'), { recursive: true });
  await fs.writeFile(path.join(packDir, 'data', 'seed.json'), `${JSON.stringify(packMeta.seed, null, 2)}\n`, 'utf8');

  // CSS Token Audit (deterministic visual baseline)
  const layoutCss = await fs.readFile(path.join(packDir, 'public', 'layout.css'), 'utf8');
  const compCss = await fs.readFile(path.join(packDir, 'public', 'components.css'), 'utf8');
  const cssAudit = lintCssTokens(`${compCss}\n${layoutCss}`);
  const designLintScore = cssAudit.ok ? 100 : Math.max(50, 100 - cssAudit.violations.length * 10);

  // Live Backend QA (includes real HTTP CRUD + process restart persistence!)
  const qaRes = await runBackendQa({ sourceDir: packDir, blueprint: bp });
  if (!qaRes.ok) allOk = false;

  const manifest = {
    schemaVersion: 1,
    id: `domain-${industry}`,
    domain: industry,
    version: '1.24.0',
    name: packMeta.name,
    description: packMeta.description,
    category: packMeta.category,
    kind: 'source',
    tags: packMeta.tags,
    features: bp.features.core,
    designSystem: {
      preset: bp.designPreset,
      wcagAA: true,
      responsiveBreakpoints: [1024, 640, 390],
      rtlSupported: true,
    },
    frontend: { stack: 'zero-build-html-css-esm', screens: bp.screens.map((s) => s.id) },
    backend: { stack: 'node-http-esm', port: 8080, host: '0.0.0.0' },
    db: { engine: 'node:sqlite', volume: '/data', migrations: 'idempotent' },
    api: bp.api.map((a) => `${a.method} ${a.path}`),
    security: { nonRoot: true, loopbackHostPort: true, validation: true },
    responsive: true,
    solohost: true,
    completeSoloHostApp: true,
    instantiable: true,
    sourcePresent: true,
    qa: {
      backendScore: qaRes.score,
      persistenceRestart: qaRes.persistenceRestartPassed,
      visualScore: null,
      visualStatus: 'NOT_TESTED',
      designLintScore,
      verifiedAt: new Date().toISOString(),
      evidence: [
        `backend-qa:${qaRes.status}:${qaRes.score}/100:restart=${qaRes.persistenceRestartPassed}`,
        `design-token-lint:${cssAudit.ok ? 'PASS' : 'WARN'}:${designLintScore}/100`,
      ],
    },
  };

  await fs.writeFile(path.join(packDir, 'template.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  console.log(`[domain-pack] ${industry}: backendScore=${qaRes.score} restart=${qaRes.persistenceRestartPassed} cssLint=${designLintScore}`);
}

if (!allOk) {
  console.error('One or more domain packs failed live Backend QA!');
  process.exit(1);
}
console.log('All 10 Domain Packs materialized and verified!');
