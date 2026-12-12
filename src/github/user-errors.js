import { t } from '../i18n/index.js';
import { localeFromLanguage } from '../ai/language.js';

/**
 * Map raw GitHub/git failures → short title + detail + single action (localized).
 * Never expose the token.
 */
export function explainGitHubError(err, { locale = 'en' } = {}) {
  const raw = String(err?.message || err || '');
  // v1.10.0: operator-precedence fix — `a || b ? 403 : 0` turned every 401 into 403 ("refused this write").
  const status = Number(err?.status || (err?.code === 'workflow_scope' ? 403 : 0)) || 0;
  const code = String(err?.code || '');
  const loc = localeFromLanguage(locale);

  if (/without ['`]?workflow['`]? scope|update workflow|create or update workflow/i.test(raw) || code === 'workflow_scope') {
    return {
      code: 'TOKEN_WORKFLOW',
      who: 'token',
      userTitle: t(loc, 'github.token_workflow.title'),
      userDetail: t(loc, 'github.token_workflow.detail'),
      userAction: t(loc, 'github.token_workflow.action'),
    };
  }

  if (status === 401 || /bad credentials|requires authentication|GITHUB_NOT_CONFIGURED|authorization is required/i.test(raw) || code === 'auth') {
    return {
      code: 'TOKEN_AUTH',
      who: 'token',
      userTitle: t(loc, 'github.token_auth.title'),
      userDetail: t(loc, 'github.token_auth.detail'),
      userAction: t(loc, 'github.token_auth.action'),
    };
  }

  if (status === 404 || code === 'not_found' || /^\s*not found\s*$/i.test(raw)) {
    return {
      code: 'NOT_FOUND',
      who: 'github',
      userTitle: t(loc, 'github.not_found.title'),
      userDetail: t(loc, 'github.not_found.detail'),
      userAction: t(loc, 'github.not_found.action'),
    };
  }

  if (status === 403 || /permission|resource not accessible|protected branch/i.test(raw) || code === 'permission') {
    return {
      code: 'TOKEN_PERMISSION',
      who: 'token',
      userTitle: t(loc, 'github.token_permission.title'),
      userDetail: t(loc, 'github.token_permission.detail'),
      userAction: t(loc, 'github.token_permission.action'),
    };
  }

  if (/fetch first|non-fast-forward|\[rejected\].*HEAD|updates were rejected/i.test(raw) || code === 'remote_ahead') {
    return {
      code: 'REMOTE_AHEAD',
      who: 'github',
      userTitle: t(loc, 'github.remote_ahead.title'),
      userDetail: t(loc, 'github.remote_ahead.detail'),
      userAction: t(loc, 'github.remote_ahead.action'),
    };
  }

  if (/file too large|file_too_large/i.test(raw) || code === 'file_too_large') {
    return {
      code: 'FILE_TOO_LARGE',
      who: 'project',
      userTitle: t(loc, 'github.file_too_large.title'),
      userDetail: t(loc, 'github.file_too_large.detail'),
      userAction: t(loc, 'github.file_too_large.action'),
    };
  }

  if (/could not resolve|enotfound|network|timed out|econnreset|fetch failed/i.test(raw) || code === 'network') {
    return {
      code: 'NETWORK',
      who: 'network',
      userTitle: t(loc, 'github.network.title'),
      userDetail: t(loc, 'github.network.detail'),
      userAction: t(loc, 'github.network.action'),
    };
  }

  if (/git not found|ENOENT.*git|spawn git/i.test(raw)) {
    return {
      code: 'GIT_MISSING',
      who: 'builder',
      userTitle: t(loc, 'github.git_missing.title'),
      userDetail: t(loc, 'github.git_missing.detail'),
      userAction: t(loc, 'github.git_missing.action'),
    };
  }

  if (/\bgit push\b|\bpush (?:was )?(?:rejected|failed)\b|failed to push/i.test(raw) || code === 'git_push') {
    return {
      code: 'GIT_PUSH',
      who: 'github',
      userTitle: t(loc, 'github.git_push.title'),
      userDetail: t(loc, 'github.git_push.detail'),
      userAction: t(loc, 'github.git_push.action'),
    };
  }

  return {
    code: 'UNKNOWN',
    who: 'unknown',
    userTitle: t(loc, 'github.unknown.title'),
    userDetail: raw.slice(0, 280) || t(loc, 'github.unknown.detail_default'),
    userAction: t(loc, 'github.unknown.action'),
  };
}

export function formatUserFacingError(explained) {
  const e = explained || {};
  return [e.userTitle, e.userDetail, e.userAction ? `→ ${e.userAction}` : ''].filter(Boolean).join('\n');
}
