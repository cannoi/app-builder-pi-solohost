/**
 * Product Blueprint Generator (`src/blueprint/generate.js`):
 * 1. Deterministic-first industry & entity mapping (0 AI calls).
 * 2. Optional single-turn schema-validated AI enrichment to fill domain nuances.
 * 3. Hash cache by brief + language + industry so unchanged briefs skip redundant AI calls.
 * 4. Persists metadata/blueprint.json.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { localeFromLanguage } from '../ai/language.js';
import { extractJson } from '../utils/validate.js';
import { normalizeBlueprint, validateBlueprint, summarizeBlueprintForUser } from './schema.js';

const BLUEPRINT_FILE = 'blueprint.json';

export const DOMAIN_PACK_BLUEPRINTS = Object.freeze({
  clinic: {
    domainPackId: 'domain-clinic',
    designPreset: 'clinical-calm',
    targetUsers: 'Doctors, vets, front-desk staff, and patients/pet owners',
    roles: [
      { id: 'doctor', name: 'Doctor / Veterinarian', permissions: ['*'] },
      { id: 'receptionist', name: 'Receptionist', permissions: ['read', 'create', 'update'] },
    ],
    entities: [
      {
        name: 'patients',
        label: 'Patients / Pets',
        fields: [
          { name: 'name', label: 'Patient / Pet Name', type: 'text', required: true },
          { name: 'species', label: 'Species / Group', type: 'text', required: true },
          { name: 'owner_name', label: 'Owner Name', type: 'text', required: true },
          { name: 'phone', label: 'Phone', type: 'phone', required: false },
          { name: 'status', label: 'Care Status', type: 'enum', options: ['waiting', 'in_care', 'discharged'], required: true, default: 'waiting' },
          { name: 'notes', label: 'Clinical Notes', type: 'textarea', required: false },
        ],
      },
      {
        name: 'appointments',
        label: 'Appointments',
        fields: [
          { name: 'patient_name', label: 'Patient', type: 'text', required: true },
          { name: 'visit_date', label: 'Visit Date', type: 'datetime', required: true },
          { name: 'reason', label: 'Visit Reason', type: 'text', required: true },
          { name: 'status', label: 'Status', type: 'enum', options: ['scheduled', 'checked_in', 'completed', 'cancelled'], required: true, default: 'scheduled' },
        ],
      },
    ],
    businessRules: [
      'Required patient and owner contact fields must pass validation before check-in.',
      'Appointments track check-in status changes persistently in SQLite.',
    ],
  },
  crm: {
    domainPackId: 'domain-crm',
    designPreset: 'solo-modern',
    targetUsers: 'Sales teams, founders, and account managers',
    roles: [
      { id: 'manager', name: 'Sales Manager', permissions: ['*'] },
      { id: 'rep', name: 'Sales Representative', permissions: ['read', 'create', 'update'] },
    ],
    entities: [
      {
        name: 'contacts',
        label: 'Customers & Leads',
        fields: [
          { name: 'name', label: 'Full Name', type: 'text', required: true },
          { name: 'email', label: 'Email', type: 'email', required: true },
          { name: 'company', label: 'Company', type: 'text', required: false },
          { name: 'stage', label: 'Pipeline Stage', type: 'enum', options: ['lead', 'qualified', 'proposal', 'won'], required: true, default: 'lead' },
          { name: 'value', label: 'Deal Value', type: 'currency', required: false, default: 0 },
        ],
      },
    ],
    businessRules: ['Every customer lead requires a valid name and email.', 'Deals move cleanly across pipeline stages.'],
  },
  commerce: {
    domainPackId: 'domain-commerce',
    designPreset: 'commerce-warm',
    targetUsers: 'Shop owners, cashiers, and inventory clerks',
    roles: [
      { id: 'owner', name: 'Shop Owner', permissions: ['*'] },
      { id: 'cashier', name: 'Cashier', permissions: ['read', 'create', 'update'] },
    ],
    entities: [
      {
        name: 'products',
        label: 'Products & Stock',
        fields: [
          { name: 'name', label: 'Product Name', type: 'text', required: true },
          { name: 'sku', label: 'SKU', type: 'text', required: true },
          { name: 'price', label: 'Price', type: 'currency', required: true },
          { name: 'stock', label: 'Stock Qty', type: 'number', required: true, default: 0 },
          { name: 'category', label: 'Category', type: 'text', required: false },
          { name: 'status', label: 'Availability', type: 'enum', options: ['in_stock', 'low_stock', 'out_of_stock'], required: true, default: 'in_stock' },
        ],
      },
    ],
    businessRules: ['Price and stock quantities must be non-negative.', 'Low stock items are highlighted on the dashboard.'],
  },
  education: {
    domainPackId: 'domain-education',
    designPreset: 'education-crisp',
    targetUsers: 'Teachers, tutors, and students',
    roles: [
      { id: 'teacher', name: 'Instructor', permissions: ['*'] },
      { id: 'student', name: 'Student', permissions: ['read'] },
    ],
    entities: [
      {
        name: 'courses',
        label: 'Courses & Classes',
        fields: [
          { name: 'title', label: 'Course Title', type: 'text', required: true },
          { name: 'instructor', label: 'Instructor', type: 'text', required: true },
          { name: 'schedule', label: 'Schedule', type: 'text', required: false },
          { name: 'enrolled', label: 'Enrolled Count', type: 'number', required: false, default: 0 },
          { name: 'status', label: 'Status', type: 'enum', options: ['open', 'in_progress', 'completed'], required: true, default: 'open' },
        ],
      },
    ],
    businessRules: ['Active courses show schedule and enrollment summary.'],
  },
  restaurant: {
    domainPackId: 'domain-restaurant',
    designPreset: 'hospitality-bistro',
    targetUsers: 'Restaurant hosts, waiters, and kitchen staff',
    roles: [
      { id: 'manager', name: 'Floor Manager', permissions: ['*'] },
      { id: 'host', name: 'Host / Server', permissions: ['read', 'create', 'update'] },
    ],
    entities: [
      {
        name: 'reservations',
        label: 'Table Reservations',
        fields: [
          { name: 'guest_name', label: 'Guest Name', type: 'text', required: true },
          { name: 'party_size', label: 'Party Size', type: 'number', required: true, default: 2 },
          { name: 'table_no', label: 'Table', type: 'text', required: true },
          { name: 'time_slot', label: 'Time Slot', type: 'datetime', required: true },
          { name: 'status', label: 'Status', type: 'enum', options: ['booked', 'seated', 'completed', 'cancelled'], required: true, default: 'booked' },
        ],
      },
    ],
    businessRules: ['Party size must be at least 1.', 'Seated reservations occupy active table counters.'],
  },
  tasks: {
    domainPackId: 'domain-tasks',
    designPreset: 'productivity-slate',
    targetUsers: 'Individuals and small teams organizing daily work',
    roles: [
      { id: 'owner', name: 'Workspace Owner', permissions: ['*'] },
      { id: 'member', name: 'Member', permissions: ['read', 'create', 'update'] },
    ],
    entities: [
      {
        name: 'tasks',
        label: 'Tasks & Projects',
        fields: [
          { name: 'title', label: 'Task Title', type: 'text', required: true },
          { name: 'priority', label: 'Priority', type: 'enum', options: ['high', 'medium', 'low'], required: true, default: 'medium' },
          { name: 'due_date', label: 'Due Date', type: 'date', required: false },
          { name: 'status', label: 'Status', type: 'enum', options: ['todo', 'doing', 'done'], required: true, default: 'todo' },
          { name: 'notes', label: 'Details', type: 'textarea', required: false },
        ],
      },
    ],
    businessRules: ['Tasks support filtering by status and priority.'],
  },
  cms: {
    domainPackId: 'domain-cms',
    designPreset: 'publishing-editorial',
    targetUsers: 'Writers, editors, and publishers',
    roles: [
      { id: 'editor', name: 'Chief Editor', permissions: ['*'] },
      { id: 'author', name: 'Author', permissions: ['read', 'create', 'update'] },
    ],
    entities: [
      {
        name: 'articles',
        label: 'Articles & Posts',
        fields: [
          { name: 'title', label: 'Headline', type: 'text', required: true },
          { name: 'author', label: 'Author', type: 'text', required: true },
          { name: 'category', label: 'Topic', type: 'text', required: false },
          { name: 'status', label: 'Publish Status', type: 'enum', options: ['draft', 'review', 'published'], required: true, default: 'draft' },
          { name: 'body', label: 'Content', type: 'textarea', required: true },
        ],
      },
    ],
    businessRules: ['Draft articles can be previewed cleanly before publishing.'],
  },
  finance: {
    domainPackId: 'domain-finance',
    designPreset: 'fintech-ledger',
    targetUsers: 'Households and small businesses tracking cashflow',
    roles: [
      { id: 'owner', name: 'Account Owner', permissions: ['*'] },
    ],
    entities: [
      {
        name: 'transactions',
        label: 'Income & Expenses',
        fields: [
          { name: 'title', label: 'Description', type: 'text', required: true },
          { name: 'kind', label: 'Type', type: 'enum', options: ['income', 'expense'], required: true, default: 'expense' },
          { name: 'amount', label: 'Amount', type: 'currency', required: true },
          { name: 'category', label: 'Category', type: 'text', required: true },
          { name: 'entry_date', label: 'Date', type: 'date', required: true },
        ],
      },
    ],
    businessRules: ['Dashboard displays total income, expense, and net balance.'],
  },
  community: {
    domainPackId: 'domain-community',
    designPreset: 'community-vibrant',
    targetUsers: 'Community moderators and members',
    roles: [
      { id: 'moderator', name: 'Moderator', permissions: ['*'] },
      { id: 'member', name: 'Member', permissions: ['read', 'create'] },
    ],
    entities: [
      {
        name: 'threads',
        label: 'Discussions & Channels',
        fields: [
          { name: 'title', label: 'Topic Title', type: 'text', required: true },
          { name: 'author', label: 'Author', type: 'text', required: true },
          { name: 'channel', label: 'Channel', type: 'text', required: false, default: 'general' },
          { name: 'status', label: 'Status', type: 'enum', options: ['open', 'pinned', 'resolved'], required: true, default: 'open' },
          { name: 'message', label: 'Message', type: 'textarea', required: true },
        ],
      },
    ],
    businessRules: ['Community threads support search, pinned announcements, and replies.'],
  },
  games: {
    domainPackId: 'domain-games',
    designPreset: 'arcade-neon',
    targetUsers: 'Casual players and leaderboard hosts',
    roles: [
      { id: 'player', name: 'Player', permissions: ['read', 'create'] },
    ],
    entities: [
      {
        name: 'scores',
        label: 'Match Scores & Challenges',
        fields: [
          { name: 'player_name', label: 'Player Name', type: 'text', required: true },
          { name: 'score', label: 'Score', type: 'number', required: true, default: 0 },
          { name: 'level', label: 'Level', type: 'number', required: false, default: 1 },
          { name: 'mode', label: 'Game Mode', type: 'enum', options: ['classic', 'timed', 'puzzle'], required: true, default: 'classic' },
        ],
      },
    ],
    businessRules: ['Scores persist in SQLite and rank leaderboard top players.'],
  },
});

const INDUSTRY_PATTERNS = [
  ['clinic', /(?:thú\s*y|bệnh\s*viện\s*thú|phòng\s*khám|bác\s*sĩ|nha\s*khoa|bệnh\s*nhân|vet(?:erinary)?|pet\s*hospital|clinic|patient|appointment|health|medical|dental)/iu],
  ['restaurant', /(?:nhà\s*hàng|quán\s*ăn|cà\s*phê|đặt\s*bàn|thực\s*đơn|bếp|f&b|restaurant|bistro|cafe|menu|reservation|table\s*booking)/iu],
  ['commerce', /(?:bán\s*hàng|tạp\s*hóa|tạp\s*hoá|cửa\s*hàng|kho\s*hàng|sản\s*phẩm|đơn\s*hàng|shop|store|commerce|ecommerce|retail|inventory|catalog|pos)/iu],
  ['finance', /(?:tài\s*chính|thu\s*chi|chi\s*tiêu|hóa\s*đơn|ngân\s*sách|sổ\s*cái|finance|budget|expense|income|ledger|invoice|accounting)/iu],
  ['education', /(?:giáo\s*dục|lớp\s*học|học\s*sinh|sinh\s*viên|khóa\s*học|giáo\s*án|course|class|student|school|tutor|education|learning)/iu],
  ['crm', /(?:crm|khách\s*hàng|chăm\s*sóc\s*khách|hợp\s*đồng|bán\s*hàng\s*b2b|customer|lead|pipeline|deal|client\s*tracker)/iu],
  ['cms', /(?:cms|blog|bài\s*viết|tin\s*tức|tạp\s*chí|biên\s*tập|article|news|editorial|publishing|post)/iu],
  ['community', /(?:cộng\s*đồng|diễn\s*đàn|trò\s*chuyện|thảo\s*luận|nhóm|community|forum|chat|social|discussion)/iu],
  ['games', /(?:trò\s*chơi|game|giải\s*trí|bảng\s*xếp\s*hạng|đố\s*vui|arcade|leaderboard|quiz\s*game|puzzle)/iu],
  ['tasks', /(?:công\s*việc|dự\s*án|nhiệm\s*vụ|ghi\s*chú|năng\s*suất|kanban|todo|task|project\s*manager|planner)/iu],
];

export function inferIndustryFromIdea(text = '') {
  const s = String(text || '').trim();
  for (const [industry, re] of INDUSTRY_PATTERNS) {
    if (re.test(s)) return industry;
  }
  return 'tasks';
}

function localizedEntityLabels(industry, loc) {
  if (loc !== 'vi') return null;
  const map = {
    clinic: {
      patients: 'Hồ sơ Thú cưng / Bệnh nhân',
      appointments: 'Lịch khám & Điều trị',
      appName: 'Quản lý Phòng khám',
      screens: [
        { id: 'dashboard', title: 'Tổng quan', purpose: 'Theo dõi ca đang khám, lịch hẹn hôm nay và cảnh báo nhanh', entity: 'patients', components: ['card', 'badge', 'skeleton'] },
        { id: 'list', title: 'Danh sách Hồ sơ', purpose: 'Tìm kiếm, lọc trạng thái và phân trang hồ sơ', entity: 'patients', components: ['input', 'select', 'table', 'modal', 'empty-state'] },
        { id: 'detail', title: 'Chi tiết Khám', purpose: 'Cập nhật chẩn đoán, ghi chú và trạng thái điều trị', entity: 'patients', components: ['card', 'form', 'toast'] },
        { id: 'settings', title: 'Cài đặt', purpose: 'Đổi giao diện 1 cú bấm, ngôn ngữ và sao lưu/khôi phục dữ liệu', entity: null, components: ['select', 'btn', 'card'] },
      ],
    },
    commerce: {
      products: 'Sản phẩm & Tồn kho',
      appName: 'Quản lý Cửa hàng',
    },
    crm: {
      contacts: 'Khách hàng & Cơ hội',
      appName: 'Quản lý Khách hàng',
    },
    finance: {
      transactions: 'Sổ Thu Chi',
      appName: 'Quản lý Tài chính',
    },
    restaurant: {
      reservations: 'Đặt bàn & Phục vụ',
      appName: 'Quản lý Nhà hàng',
    },
    education: {
      courses: 'Khóa học & Lớp học',
      appName: 'Quản lý Lớp học',
    },
    cms: {
      articles: 'Bài viết & Xuất bản',
      appName: 'Hệ thống Xuất bản',
    },
    community: {
      threads: 'Chủ đề Thảo luận',
      appName: 'Cộng đồng Trò chuyện',
    },
    games: {
      scores: 'Bảng xếp hạng & Ván chơi',
      appName: 'Trò chơi Giải trí',
    },
    tasks: {
      tasks: 'Công việc & Tiến độ',
      appName: 'Quản lý Công việc',
    },
  };
  return map[industry] || null;
}

export function buildDeterministicBlueprint({
  idea = '',
  brief = {},
  language = 'English',
  projectMemory = null,
  preferences = null,
} = {}) {
  const goalText = String(idea || brief?.goal || brief?.title || projectMemory?.summary || 'Manage records efficiently').trim();
  const industry = brief?.industry ? String(brief.industry).toLowerCase() : inferIndustryFromIdea(goalText);
  const pack = DOMAIN_PACK_BLUEPRINTS[industry] || DOMAIN_PACK_BLUEPRINTS.tasks;
  const loc = localeFromLanguage(language || 'English');
  const viLabels = localizedEntityLabels(industry, loc);

  const entities = pack.entities.map((e) => ({
    ...e,
    label: (viLabels && viLabels[e.name]) || e.label,
  }));

  const appName = String(brief?.appName || brief?.title || '').trim()
    || (goalText.length <= 42 ? goalText : (viLabels?.appName || `${industry.charAt(0).toUpperCase() + industry.slice(1)} Studio`));

  const languages = [...new Set([loc || 'en', 'en'])];
  if (Array.isArray(preferences?.languages)) {
    for (const l of preferences.languages) {
      if (l && !languages.includes(l)) languages.push(l);
    }
  }

  const requireAuth = Boolean(
    brief?.security?.authRequired
    || /(?:login|auth|password|đăng\s*nhập|phân\s*quyền|multi[- ]user)/iu.test(goalText),
  );

  const coreFeatures = Array.isArray(brief?.mustHave) && brief.mustHave.length
    ? brief.mustHave.map((x) => String(x?.title || x?.name || x || '').trim()).filter(Boolean)
    : [
        loc === 'vi' ? 'Bảng tổng quan theo thời gian thực' : 'Real-time summary dashboard',
        loc === 'vi' ? 'Tìm kiếm, lọc, sắp xếp và phân trang danh sách' : 'Searchable, filterable, paginated list',
        loc === 'vi' ? 'Thêm / sửa / xem chi tiết / xoá lưu bền vững SQLite' : 'Create, edit, detail view, delete in SQLite',
        loc === 'vi' ? 'Sao lưu / khôi phục dữ liệu & đổi giao diện 1 cú bấm' : 'JSON backup/restore & 1-click theme switch',
      ];

  const screens = viLabels?.screens || [
    { id: 'dashboard', title: loc === 'vi' ? 'Tổng quan' : 'Dashboard', purpose: loc === 'vi' ? 'Số liệu tổng hợp & mục gần đây' : 'Key metrics and recent activity', entity: entities[0]?.name || 'records', components: ['card', 'badge', 'skeleton'] },
    { id: 'list', title: loc === 'vi' ? 'Danh sách' : 'Records', purpose: loc === 'vi' ? 'Tìm kiếm, lọc, sắp xếp và phân trang' : 'Search, filter, sort, and paginate', entity: entities[0]?.name || 'records', components: ['input', 'select', 'table', 'modal', 'empty-state'] },
    { id: 'detail', title: loc === 'vi' ? 'Chi tiết' : 'Detail', purpose: loc === 'vi' ? 'Xem chi tiết và cập nhật từng bản ghi' : 'Inspect and update individual records', entity: entities[0]?.name || 'records', components: ['card', 'form', 'toast'] },
    { id: 'settings', title: loc === 'vi' ? 'Cài đặt' : 'Settings', purpose: loc === 'vi' ? 'Ngôn ngữ, đổi giao diện 1 cú bấm, sao lưu & khôi phục' : 'Language selector, 1-click theme swap, backup & restore', entity: null, components: ['select', 'btn', 'card'] },
  ];

  const bp = normalizeBlueprint({
    appName,
    summary: goalText,
    industry,
    domainPackId: pack.domainPackId,
    designPreset: preferences?.designPreset || brief?.designPreset || pack.designPreset,
    targetUsers: brief?.targetUsers || pack.targetUsers,
    roles: pack.roles,
    features: {
      core: coreFeatures,
      optional: Array.isArray(brief?.niceToHave) ? brief.niceToHave.map(String) : ['Add 9 Pi languages', 'Dark/Light theme'],
    },
    entities,
    screens,
    businessRules: pack.businessRules,
    security: { authRequired: requireAuth, rolesProtected: requireAuth, validation: true },
    languages,
  });

  return bp;
}

const blueprintCache = new Map();

export async function generateBlueprintFromBrief({
  idea = '',
  brief = {},
  language = 'English',
  projectMemory = null,
  preferences = null,
  aiComplete = null,
  modelSelection = null,
  useAi = true,
} = {}) {
  const deterministicBp = buildDeterministicBlueprint({ idea, brief, language, projectMemory, preferences });
  const cacheKey = createHash('sha256')
    .update(JSON.stringify({ idea, brief, language, baseHash: deterministicBp.blueprintHash }))
    .digest('hex');

  if (blueprintCache.has(cacheKey)) {
    return { ...blueprintCache.get(cacheKey), cached: true };
  }

  let finalBp = deterministicBp;
  let aiCalls = 0;

  if (useAi && typeof aiComplete === 'function') {
    try {
      const prompt = [
        'Refine this deterministic Product Blueprint JSON to match the exact domain nuances requested by the user.',
        'Keep every existing core field structure intact (roles, entities, screens, api, acceptance, deployment.dataVolume="/data", languages).',
        'Return ONLY valid JSON matching the refined blueprint.',
        `USER IDEA (${language}): ${String(idea || brief?.goal || '').slice(0, 1200)}`,
        `BASE BLUEPRINT:\n${JSON.stringify(deterministicBp, null, 2)}`,
      ].join('\n\n');

      const res = await aiComplete({
        task: 'PANEL_PLANNING',
        json: true,
        modelSelection,
        system: 'You are Product Architect. Refine domain entities, labels, and acceptance criteria cleanly in JSON.',
        prompt,
      });
      aiCalls += 1;
      const candidate = res?.json || extractJson(res?.text || '');
      if (candidate && typeof candidate === 'object') {
        const merged = {
          ...deterministicBp,
          ...candidate,
          deployment: { ...deterministicBp.deployment, ...(candidate.deployment || {}), dataVolume: '/data' },
          languages: Array.isArray(candidate.languages) && candidate.languages.length ? candidate.languages : deterministicBp.languages,
        };
        const checked = validateBlueprint(merged);
        if (checked.ok) {
          finalBp = checked.blueprint;
        }
      }
    } catch {
      // Deterministic blueprint already guarantees full validity
    }
  }

  const userSummary = summarizeBlueprintForUser(finalBp, language);
  const out = { blueprint: finalBp, summary: userSummary, aiCalls, cached: false };
  blueprintCache.set(cacheKey, out);
  return out;
}

export async function saveBlueprintToDir(targetDir, blueprint) {
  const norm = blueprint?.blueprintHash ? blueprint : normalizeBlueprint(blueprint);
  const metaDir = path.join(targetDir, 'metadata');
  await fs.mkdir(metaDir, { recursive: true });
  const filePath = path.join(metaDir, BLUEPRINT_FILE);
  await fs.writeFile(filePath, `${JSON.stringify(norm, null, 2)}\n`, 'utf8');
  return filePath;
}

export async function readBlueprintFromDir(targetDir) {
  try {
    const raw = await fs.readFile(path.join(targetDir, 'metadata', BLUEPRINT_FILE), 'utf8');
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

export default {
  DOMAIN_PACK_BLUEPRINTS,
  inferIndustryFromIdea,
  buildDeterministicBlueprint,
  generateBlueprintFromBrief,
  saveBlueprintToDir,
  readBlueprintFromDir,
};
