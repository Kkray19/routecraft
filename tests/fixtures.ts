// A command list shaped like this machine's (engineering, finance, daloopa,
// anthropic-skills plugins plus built-ins) for registry and matching tests.

export const COMMANDS = [
  { name: 'clear', description: 'Clear conversation history', source: 'builtin' },
  { name: 'model', description: 'Set the AI model', source: 'builtin' },
  { name: 'debug', description: 'Enable debug logging for this session and help diagnose issues', source: 'builtin' },
  { name: 'verify', description: 'Verify that a code change actually does what it is supposed to', source: 'builtin' },
  { name: 'code-review', description: 'Review the current diff for correctness bugs', source: 'builtin' },
  { name: 'security-review', description: 'Complete a security review of the pending changes', source: 'builtin' },
  { name: 'plugin-authoring', description: 'Make a mod: a live pane, band, status line, toast or hook inside Claude Code', source: 'builtin' },
  { name: 'engineering:debug', description: 'Structured debugging session — reproduce, isolate, diagnose, and fix.', source: 'plugin', plugin: 'engineering' },
  { name: 'engineering:code-review', description: 'Review code changes for security, performance, and correctness.', source: 'plugin', plugin: 'engineering' },
  { name: 'engineering:testing-strategy', description: 'Design test strategies and test plans.', source: 'plugin', plugin: 'engineering' },
  { name: 'engineering:architecture', description: 'Create or evaluate an architecture decision record (ADR).', source: 'plugin', plugin: 'engineering' },
  { name: 'engineering:system-design', description: 'Design systems, services, and architectures.', source: 'plugin', plugin: 'engineering' },
  { name: 'engineering:documentation', description: 'Write and maintain technical documentation.', source: 'plugin', plugin: 'engineering' },
  { name: 'anthropic-skills:skill-creator', description: 'Create new skills and improve existing ones.', source: 'plugin', plugin: 'anthropic-skills' },
  { name: 'anthropic-skills:pdf', description: 'Read, create and edit PDF files. Do not use for scanned image OCR pipelines or handwriting recognition.', source: 'plugin', plugin: 'anthropic-skills' },
  { name: 'daloopa:dcf', description: 'Discounted cash flow valuation with sensitivity analysis', source: 'plugin', plugin: 'daloopa' },
  { name: 'finance:reconciliation', description: 'Reconcile accounts by comparing GL balances to subledgers', source: 'plugin', plugin: 'finance' },
  { name: 'route', description: 'RouteCraft', source: 'plugin', plugin: 'routecraft' },
  { name: 'mcp__x__y', description: 'an MCP prompt', source: 'mcp' },
]

export const ENABLED_PLUGINS = { 'engineering@x': true, 'finance@x': true, 'old-thing@x': false }
