import { runBrowserAgent } from '../runner/playwright-runner.js';

export const BROWSER_AGENT_TOOL_SCHEMA = {
  name: 'browser_agent',
  description: 'Control a real Chromium browser on a preview/staging/local URL to operate UI flows, verify runtime/console/network errors, or run app E2E checks with structured evidence.',
  parameters: {
    type: 'object',
    required: ['url', 'mode', 'goal'],
    properties: {
      url: { type: 'string', description: 'Target HTTP/HTTPS URL of the running app.' },
      mode: {
        type: 'string',
        enum: ['verify-error', 'test-app', 'action'],
        description: 'verify-error: check page render/console/network errors; test-app: run UI steps & assertions; action: perform user-requested browser actions.'
      },
      goal: { type: 'string', description: 'Specific objective to accomplish or verify.' },
      steps: { type: 'array', items: { type: 'string' }, description: 'Optional ordered steps or hints.' },
      assertions: { type: 'array', items: { type: 'string' }, description: 'Expected outcomes to verify.' },
      viewport: {
        type: 'object',
        properties: {
          width: { type: 'integer', default: 1280 },
          height: { type: 'integer', default: 800 }
        }
      },
      maxSteps: { type: 'integer', default: 12, minimum: 1, maximum: 30 },
      timeoutMs: { type: 'integer', default: 20000, minimum: 2000, maximum: 120000 },
      captureScreenshot: { type: 'boolean', default: true }
    }
  }
};

export const BROWSER_AGENT_SYSTEM_PROMPT = `
[BROWSER AGENT PROTOCOL]
Use the browser_agent tool whenever a preview/local URL is available or when UI behavior must be verified.
1. Choose mode accurately:
   - verify-error: inspect initial render, consoleErrors, pageErrors, and HTTP >= 400 failedRequests.
   - test-app: execute user journeys (navigate, fill forms, click actions) and verify assertions.
   - action: carry out direct user browser requests and report observed state.
2. Never guess DOM or runtime behavior when browser_agent can inspect the running page.
3. Feed consoleErrors, pageErrors, failedRequests, domSummary, and screenshot evidence directly into targeted code fixes.
`.trim();

export function createAppBuilderBrowserBridge({ llmComplete = null, evidenceDir = '/tmp/solohost-browser-agent' } = {}) {
  return {
    toolSchema: BROWSER_AGENT_TOOL_SCHEMA,
    systemPrompt: BROWSER_AGENT_SYSTEM_PROMPT,
    async execute(params = {}) {
      return runBrowserAgent({
        allowDestructive: Boolean(params.allowDestructive),
        ...params,
        evidenceDir: params.evidenceDir || evidenceDir,
        llmComplete
      });
    }
  };
}
