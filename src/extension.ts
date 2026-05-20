import * as vscode from 'vscode';

type Complexity = 'simple' | 'moderate' | 'complex';
type ModelTier = 'fast' | 'balanced' | 'premium' | 'unknown';

type AnalysisDimension =
  | 'taskShape'
  | 'reasoningDepth'
  | 'domainRisk'
  | 'dataSensitivity'
  | 'outputStrictness'
  | 'businessCriticality';

type AnalysisResult = {
  complexity: Complexity;
  score: number;
  normalizedScore: number;
  reasons: string[];
  recommendedTier: Exclude<ModelTier, 'unknown'>;
  dimensions: Record<AnalysisDimension, number>;
  triggeredGuardrails: string[];
};

type ActiveModel = {
  raw: string;
  normalized: string;
  tier: ModelTier;
};

type BlockDecision = {
  block: boolean;
  reason: string;
};

type TokenEstimate = {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
};

type TokenUsage = {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
};

type GuardrailConfig = {
  securityToPremiumOnly: boolean;
  complianceToPremiumOnly: boolean;
  paymentsToPremiumOnly: boolean;
  productionIncidentToPremiumOnly: boolean;
  sensitiveDataToPremiumOnly: boolean;
};

type RoutingPolicy = {
  policyName: string;
  strategy: 'cost-first' | 'balanced' | 'quality-first';
  thresholds: {
    fastMax: number;
    balancedMax: number;
  };
  weights: Record<AnalysisDimension, number>;
  guardrails: GuardrailConfig;
};

type ModelMapConfig = {
  fast: string[];
  balanced: string[];
  premium: string[];
};

const DEFAULT_POLICY: RoutingPolicy = {
  policyName: 'organization-default',
  strategy: 'cost-first',
  thresholds: {
    fastMax: 6,
    balancedMax: 12
  },
  weights: {
    taskShape: 1.2,
    reasoningDepth: 1.5,
    domainRisk: 1.8,
    dataSensitivity: 2.0,
    outputStrictness: 1.1,
    businessCriticality: 1.6
  },
  guardrails: {
    securityToPremiumOnly: true,
    complianceToPremiumOnly: true,
    paymentsToPremiumOnly: true,
    productionIncidentToPremiumOnly: true,
    sensitiveDataToPremiumOnly: true
  }
};

const DEFAULT_MODEL_MAP: ModelMapConfig = {
  fast: [
    'gpt-4o',
    'gpt4o',
    'gemini-flash',
    'flash',
    'claude-haiku',
    'haiku'
  ],
  balanced: [
    'claude-sonnet',
    'sonnet',
    'gpt-4.1',
    'gpt4.1'
  ],
  premium: [
    'claude-opus',
    'opus',
    'deepseek-r1',
    'reasoning',
    'gpt-high',
    'corpus-high',
    'o3',
    'o4',
  ]
};

export function activate(context: vscode.ExtensionContext) {
  registerLauncherCommand(context);
  registerChatParticipant(context);
}

export function deactivate() {}

function registerLauncherCommand(context: vscode.ExtensionContext) {
  const command = vscode.commands.registerCommand('smartModelGuard.ask', async () => {
    const config = vscode.workspace.getConfiguration('smartModelGuard');
    const preferSelectedText = config.get<boolean>('preferSelectedText', true);
    const defaultPromptPrefix = config.get<string>('defaultPromptPrefix', '');

    const selectedText = getSelectedText();
    const suggestedPrompt = buildSuggestedPrompt(
      selectedText,
      preferSelectedText,
      defaultPromptPrefix
    );

    const userPrompt = await vscode.window.showInputBox({
      title: 'Smart Guard',
      prompt: 'Enter the prompt you want to send to @smart-guard',
      value: suggestedPrompt,
      placeHolder: 'Example: explain this component'
    });

    if (!userPrompt?.trim()) {
      return;
    }

    await vscode.commands.executeCommand('workbench.action.chat.open', {
      query: `@smart-guard /recommend ${userPrompt.trim()}`,
      isPartialQuery: true
    });
  });

  context.subscriptions.push(command);
}

function registerChatParticipant(context: vscode.ExtensionContext) {
  const handler: vscode.ChatRequestHandler = async (request, chatContext, stream, token) => {
    const originalPrompt = request.prompt?.trim() ?? '';
    const mode = request.command === 'explain' ? 'explain' : 'recommend';

    if (!originalPrompt) {
      stream.markdown('Please provide a prompt to analyze.');
      return { metadata: { mode: 'empty' } };
    }

    const activeModel = extractModelFromRequest(request);

    return handleAnalyzedRequest({
      request,
      stream,
      token,
      mode,
      promptToAnalyze: originalPrompt,
      activeModel
    });
  };

  const participant = vscode.chat.createChatParticipant(
    'smart-model-guard.smart-guard',
    handler
  );

  participant.iconPath = new vscode.ThemeIcon('shield');

  participant.followupProvider = {
    provideFollowups() {
      return [
        {
          label: 'Analyze and answer',
          prompt: 'Explain this component',
          command: 'recommend'
        },
        {
          label: 'Only explain complexity',
          prompt: 'Explain this component',
          command: 'explain'
        }
      ];
    }
  };

  context.subscriptions.push(participant);
}

async function handleAnalyzedRequest(args: {
  request: vscode.ChatRequest;
  stream: vscode.ChatResponseStream;
  token: vscode.CancellationToken;
  mode: 'recommend' | 'explain';
  promptToAnalyze: string;
  activeModel: ActiveModel | null;
}) {
  const { request, stream, token, mode, promptToAnalyze, activeModel } = args;

  stream.progress('Analyzing prompt complexity...');

  const policy = loadRoutingPolicy();
  const analysis = analyzePrompt(promptToAnalyze, policy);
  const tokenEstimate = buildTokenEstimate(promptToAnalyze, analysis);

  // stream.markdown(renderUsagePreviewMarkdown(tokenEstimate, analysis, activeModel));
  stream.markdown('\n\n---\n\n');

  if (mode === 'explain') {
    stream.markdown(renderExplainMarkdown(promptToAnalyze, analysis, activeModel, policy));
    return {
      metadata: {
        mode: 'explain',
        complexity: analysis.complexity,
        recommendedTier: analysis.recommendedTier,
        activeModel: activeModel?.normalized ?? null
      }
    };
  }

  stream.markdown(renderRecommendationMarkdown(promptToAnalyze, analysis, activeModel, policy));

  const blockDecision = mustBlockRequest(activeModel, analysis);

  if (blockDecision.block) {
    stream.markdown(`

---

## Request blocked

${blockDecision.reason}

### What to do next
- Select a cheaper allowed model when the prompt is simple or moderate
- Select a stronger allowed model when the prompt needs more capability
- Use premium only for security, compliance, payments, incidents, or sensitive data
`);
    return {
      metadata: {
        mode,
        blocked: true,
        complexity: analysis.complexity,
        recommendedTier: analysis.recommendedTier,
        activeModel: activeModel?.normalized ?? null
      }
    };
  }

  // NEW: warn but do not block if model is stronger than necessary
  if (isOverkillModel(activeModel, analysis)) {
    const recommendedTier = analysis.recommendedTier;
    const recommendedModelName = pickRecommendedModelName(recommendedTier);

    const recommendedText = recommendedModelName
      ? `For this prompt, **${recommendedTier}** tier is enough; for example, \`${escapeMarkdownInline(
          recommendedModelName
        )}\` would be a good choice.`
      : `For this prompt, a **${recommendedTier}** tier model would be sufficient.`;

    stream.markdown(`

> You selected a **${activeModel?.tier}** model (\`${escapeMarkdownInline(
      activeModel!.raw
    )}\`), which is stronger and likely higher-consumption than needed.  
> ${recommendedText}  
> The request will continue with your current model.
`);
  }

  stream.markdown(`

---

## Answer
`);

  try {
    const response = await request.model.sendRequest(
      [vscode.LanguageModelChatMessage.User(promptToAnalyze)],
      {},
      token
    );

    const usage = tryReadUsageMetadata(response);

    for await (const part of response.stream) {
      if (part instanceof vscode.LanguageModelTextPart) {
        stream.markdown(part.value);
      }
    }

    stream.markdown(`

---

${renderActualUsageMarkdown(usage)}
`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    stream.markdown(`

I could not fetch the final model response. ${escapeMarkdownInline(message)}
`);
  }

  return {
    metadata: {
      mode,
      blocked: false,
      complexity: analysis.complexity,
      recommendedTier: analysis.recommendedTier,
      activeModel: activeModel?.normalized ?? null
    }
  };
}

function loadRoutingPolicy(): RoutingPolicy {
  const config = vscode.workspace.getConfiguration('smartModelGuard');
  const configured = config.get<Partial<RoutingPolicy>>('routingPolicy');

  return {
    ...DEFAULT_POLICY,
    ...configured,
    thresholds: {
      ...DEFAULT_POLICY.thresholds,
      ...(configured?.thresholds ?? {})
    },
    weights: {
      ...DEFAULT_POLICY.weights,
      ...(configured?.weights ?? {})
    },
    guardrails: {
      ...DEFAULT_POLICY.guardrails,
      ...(configured?.guardrails ?? {})
    }
  };
}

function loadModelMap(): ModelMapConfig {
  const config = vscode.workspace.getConfiguration('smartModelGuard');
  const configured = config.get<Partial<ModelMapConfig>>('modelMap');

  return {
    fast: configured?.fast ?? DEFAULT_MODEL_MAP.fast,
    balanced: configured?.balanced ?? DEFAULT_MODEL_MAP.balanced,
    premium: configured?.premium ?? DEFAULT_MODEL_MAP.premium
  };
}

function extractModelFromRequest(request: vscode.ChatRequest): ActiveModel | null {
  const modelId = request.model?.id?.trim();
  if (!modelId) {
    return null;
  }

  const normalized = modelId.toLowerCase();

  return {
    raw: modelId,
    normalized,
    tier: classifyModelTier(normalized)
  };
}

function classifyModelTier(model: string): ModelTier {
  const normalized = model.toLowerCase().trim();
  const modelMap = loadModelMap();

  if (matchesAnyModelToken(normalized, modelMap.fast)) {
    return 'fast';
  }

  if (matchesAnyModelToken(normalized, modelMap.balanced)) {
    return 'balanced';
  }

  if (matchesAnyModelToken(normalized, modelMap.premium)) {
    return 'premium';
  }

  if (/(^|[:/.-])o3($|[:/.-])/.test(normalized) || /(^|[:/.-])o4($|[:/.-])/.test(normalized)) {
    return 'premium';
  }

  return 'unknown';
}

function matchesAnyModelToken(model: string, tokens: string[]): boolean {
  return tokens.some(token => model.includes(token.toLowerCase()));
}

function getSelectedText(): string {
  const editor = vscode.window.activeTextEditor;
  if (!editor) {
    return '';
  }

  const selection = editor.selection;
  if (selection.isEmpty) {
    return '';
  }

  return editor.document.getText(selection).trim();
}

function buildSuggestedPrompt(
  selectedText: string,
  preferSelectedText: boolean,
  defaultPromptPrefix: string
): string {
  const prefix = defaultPromptPrefix?.trim();
  const selected = selectedText?.trim();

  if (preferSelectedText && selected) {
    return prefix ? `${prefix}\n\n${selected}` : `Explain this code:\n\n${selected}`;
  }

  return prefix || '';
}

function estimateTokens(text: string): number {
  const normalized = text.trim();
  if (!normalized) {
    return 0;
  }

  return Math.max(1, Math.ceil(normalized.length / 4));
}

function estimateOutputTokens(analysis: AnalysisResult, prompt: string): number {
  const inputEstimate = estimateTokens(prompt);

  if (analysis.recommendedTier === 'fast') {
    return Math.max(80, inputEstimate * 8);
  }

  if (analysis.recommendedTier === 'balanced') {
    return Math.max(160, inputEstimate * 10);
  }

  return Math.max(260, inputEstimate * 12);
}

function buildTokenEstimate(prompt: string, analysis: AnalysisResult): TokenEstimate {
  const inputTokens = estimateTokens(prompt);
  const outputTokens = estimateOutputTokens(analysis, prompt);

  return {
    inputTokens,
    outputTokens,
    totalTokens: inputTokens + outputTokens
  };
}

function renderUsagePreviewMarkdown(
  estimate: TokenEstimate,
  analysis: AnalysisResult,
  activeModel: ActiveModel | null
): string {
  return `## Usage preview

- Current model: ${activeModel?.raw ?? 'unknown'}
- Classified tier: ${activeModel?.tier ?? 'unknown'}
- Estimated input tokens: ${estimate.inputTokens}
- Estimated output tokens: ${estimate.outputTokens}
- Estimated total tokens: ${estimate.totalTokens}
- Complexity: ${analysis.complexity}
- Recommended tier: ${analysis.recommendedTier}`;
}

function tryReadUsageMetadata(response: unknown): TokenUsage | null {
  const candidate = response as {
    usage?: {
      inputTokens?: number;
      outputTokens?: number;
      totalTokens?: number;
    };
    metadata?: {
      usage?: {
        inputTokens?: number;
        outputTokens?: number;
        totalTokens?: number;
      };
    };
  };

  const usage = candidate?.usage ?? candidate?.metadata?.usage;

  if (!usage) {
    return null;
  }

  return {
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    totalTokens: usage.totalTokens
  };
}

function renderActualUsageMarkdown(usage: TokenUsage | null): string {
  if (!usage) {
    return `## Usage

Actual token usage was not exposed by the current model/provider, so only the estimate is available.`;
  }

  return `## Usage

- Actual input tokens: ${usage.inputTokens ?? 'n/a'}
- Actual output tokens: ${usage.outputTokens ?? 'n/a'}
- Actual total tokens: ${usage.totalTokens ?? 'n/a'}`;
}

function analyzePrompt(prompt: string, policy: RoutingPolicy): AnalysisResult {
  const text = prompt.toLowerCase().trim();
  const reasons: string[] = [];
  const triggeredGuardrails: string[] = [];

  const dimensions: Record<AnalysisDimension, number> = {
    taskShape: scoreTaskShape(text, reasons),
    reasoningDepth: scoreReasoningDepth(text, reasons),
    domainRisk: scoreDomainRisk(text, reasons),
    dataSensitivity: scoreDataSensitivity(text, reasons),
    outputStrictness: scoreOutputStrictness(text, reasons),
    businessCriticality: scoreBusinessCriticality(text, reasons)
  };

  if (
    policy.guardrails.securityToPremiumOnly &&
    hasAny(text, ['security', 'vulnerability', 'auth', 'authorization', 'authentication', 'penetration'])
  ) {
    triggeredGuardrails.push('Security-sensitive prompt');
  }

  if (
    policy.guardrails.complianceToPremiumOnly &&
    hasAny(text, ['compliance', 'regulatory', 'audit', 'gdpr', 'pci', 'sox', 'hipaa'])
  ) {
    triggeredGuardrails.push('Compliance-sensitive prompt');
  }

  if (
    policy.guardrails.paymentsToPremiumOnly &&
    hasAny(text, ['payment', 'transaction', 'checkout', 'billing', 'refund', 'settlement'])
  ) {
    triggeredGuardrails.push('Payments-sensitive prompt');
  }

  if (
    policy.guardrails.productionIncidentToPremiumOnly &&
    hasAny(text, ['production issue', 'prod issue', 'incident', 'outage', 'sev1', 'sev2', 'root cause'])
  ) {
    triggeredGuardrails.push('Production incident prompt');
  }

  if (
    policy.guardrails.sensitiveDataToPremiumOnly &&
    hasAny(text, ['customer data', 'pii', 'personal data', 'confidential', 'secret key', 'api key', 'token'])
  ) {
    triggeredGuardrails.push('Sensitive-data prompt');
  }

  const weightedScore =
    dimensions.taskShape * policy.weights.taskShape +
    dimensions.reasoningDepth * policy.weights.reasoningDepth +
    dimensions.domainRisk * policy.weights.domainRisk +
    dimensions.dataSensitivity * policy.weights.dataSensitivity +
    dimensions.outputStrictness * policy.weights.outputStrictness +
    dimensions.businessCriticality * policy.weights.businessCriticality;

  const score = Math.round(weightedScore);

  let recommendedTier: Exclude<ModelTier, 'unknown'>;
  if (triggeredGuardrails.length > 0) {
    recommendedTier = 'premium';
  } else if (score <= policy.thresholds.fastMax) {
    recommendedTier = 'fast';
  } else if (score <= policy.thresholds.balancedMax) {
    recommendedTier = 'balanced';
  } else {
    recommendedTier = 'premium';
  }

  let complexity: Complexity;
  if (recommendedTier === 'fast') {
    complexity = 'simple';
  } else if (recommendedTier === 'balanced') {
    complexity = 'moderate';
  } else {
    complexity = 'complex';
  }

  if (triggeredGuardrails.length > 0) {
    reasons.push(`Hard guardrails triggered: ${triggeredGuardrails.join(', ')}.`);
  }

  if (reasons.length === 0) {
    reasons.push('The prompt looks routine and low risk.');
  }

  const maxPossibleScore =
    5 * policy.weights.taskShape +
    5 * policy.weights.reasoningDepth +
    5 * policy.weights.domainRisk +
    5 * policy.weights.dataSensitivity +
    5 * policy.weights.outputStrictness +
    5 * policy.weights.businessCriticality;

  const normalizedScore = Number((score / maxPossibleScore).toFixed(2));

  return {
    complexity,
    score,
    normalizedScore,
    reasons,
    recommendedTier,
    dimensions,
    triggeredGuardrails
  };
}

function scoreTaskShape(text: string, reasons: string[]): number {
  let score = 1;

  const multiStepSignals = countMatches(text, [
    ' and ',
    ' then ',
    ' also ',
    ' compare ',
    ' evaluate ',
    ' design ',
    ' plan ',
    ' step by step ',
    ' break down '
  ]);

  if (multiStepSignals >= 2) {
    score += 2;
    reasons.push('The prompt appears to ask for multiple steps or outputs.');
  }

  const wordCount = text.split(/\s+/).filter(Boolean).length;
  if (wordCount > 60) {
    score += 2;
    reasons.push('The prompt is long and likely carries more context.');
  } else if (wordCount < 12) {
    score = Math.max(0, score - 1);
    reasons.push('The prompt is short and likely narrow in scope.');
  }

  return clampScore(score);
}

function scoreReasoningDepth(text: string, reasons: string[]): number {
  let score = 0;

  if (hasAny(text, ['architecture', 'tradeoff', 'system design', 'migration', 'root cause', 'evaluate options'])) {
    score += 3;
    reasons.push('The prompt requires deeper reasoning or tradeoff analysis.');
  }

  if (hasAny(text, ['why', 'compare', 'pros and cons', 'decision', 'strategy', 'design workflow'])) {
    score += 2;
  }

  if (hasAny(text, ['explain', 'summarize', 'rename', 'format', 'fix typo', 'what is'])) {
    score -= 1;
    reasons.push('The prompt includes routine or explanatory signals.');
  }

  return clampScore(score);
}

function scoreDomainRisk(text: string, reasons: string[]): number {
  let score = 0;

  if (hasAny(text, ['security', 'auth', 'compliance', 'payment', 'audit', 'legal', 'privacy'])) {
    score += 4;
    reasons.push('The prompt touches a higher-risk business or regulatory domain.');
  }

  if (hasAny(text, ['production issue', 'incident', 'outage', 'customer impact', 'sev1', 'sev2'])) {
    score += 4;
    reasons.push('The prompt is tied to production or operational risk.');
  }

  return clampScore(score);
}

function scoreDataSensitivity(text: string, reasons: string[]): number {
  let score = 0;

  if (hasAny(text, ['pii', 'personal data', 'customer data', 'confidential', 'internal only'])) {
    score += 4;
    reasons.push('The prompt appears to include or reference sensitive data.');
  }

  if (hasAny(text, ['secret', 'api key', 'access token', 'credentials', 'password'])) {
    score += 5;
    reasons.push('The prompt appears to involve secrets or credentials.');
  }

  return clampScore(score);
}

function scoreOutputStrictness(text: string, reasons: string[]): number {
  let score = 0;

  if (hasAny(text, ['generate code', 'write sql', 'migration plan', 'policy', 'runbook', 'production-ready'])) {
    score += 3;
    reasons.push('The requested output appears to require precision or production readiness.');
  }

  if (hasAny(text, ['json', 'schema', 'typescript', 'unit test', 'integration test', 'acceptance criteria'])) {
    score += 2;
  }

  return clampScore(score);
}

function scoreBusinessCriticality(text: string, reasons: string[]): number {
  let score = 0;

  if (hasAny(text, ['customer-facing', 'release blocker', 'hotfix', 'sla', 'critical', 'incident'])) {
    score += 4;
    reasons.push('The prompt looks business-critical or time-sensitive.');
  }

  if (hasAny(text, ['prototype', 'draft', 'brainstorm', 'example'])) {
    score -= 1;
    reasons.push('The prompt appears exploratory rather than business-critical.');
  }

  return clampScore(score);
}

function mustBlockRequest(
  activeModel: ActiveModel | null,
  analysis: AnalysisResult
): BlockDecision {
  if (!activeModel) {
    return {
      block: false,
      reason: ''
    };
  }

  if (analysis.triggeredGuardrails.length > 0 && activeModel.tier !== 'premium') {
    return {
      block: true,
      reason:
        `This prompt triggered organization guardrails (${analysis.triggeredGuardrails.join(', ')}), so it must use a premium model. Current model: ${activeModel.raw}.`
    };
  }

  if (activeModel.tier === 'unknown') {
    return {
      block: false,
      reason: ''
    };
  }

  const tierRank: Record<Exclude<ModelTier, 'unknown'>, number> = {
    fast: 1,
    balanced: 2,
    premium: 3
  };

  const activeRank = tierRank[activeModel.tier];
  const recommendedRank = tierRank[analysis.recommendedTier];

  if (activeRank < recommendedRank) {
    return {
      block: true,
      reason:
        `The selected model is below the organization policy for this prompt. Current model: ${activeModel.raw} (${activeModel.tier}). Required tier: ${analysis.recommendedTier}.`
    };
  }

  return {
    block: false,
    reason: ''
  };
}

// NEW: detect when the model is stronger than necessary
function isOverkillModel(
  activeModel: ActiveModel | null,
  analysis: AnalysisResult
): boolean {
  if (!activeModel || activeModel.tier === 'unknown') {
    return false;
  }

  const tierRank: Record<Exclude<ModelTier, 'unknown'>, number> = {
    fast: 1,
    balanced: 2,
    premium: 3
  };

  const activeRank = tierRank[activeModel.tier];
  const recommendedRank = tierRank[analysis.recommendedTier];

  // overkill: active model is stronger than recommended
  return activeRank > recommendedRank;
}

// NEW: pick a concrete recommended model name from the configured map
function pickRecommendedModelName(
  recommendedTier: Exclude<ModelTier, 'unknown'>
): string | null {
  const map = loadModelMap();

  if (recommendedTier === 'fast') {
    return map.fast[0] ?? null;
  }
  if (recommendedTier === 'balanced') {
    return map.balanced[0] ?? null;
  }
  return map.premium[0] ?? null;
}

function renderExplainMarkdown(
  prompt: string,
  analysis: AnalysisResult,
  activeModel: ActiveModel | null,
  policy: RoutingPolicy
): string {
  const reasons = analysis.reasons.map(reason => `- ${reason}`).join('\n');
  const dimensions = Object.entries(analysis.dimensions)
    .map(([key, value]) => `- ${key}: ${value}/5`)
    .join('\n');

  const modelNote = activeModel
    ? `

### Current model
The current chat model is \`${escapeMarkdownInline(activeModel.raw)}\`.
Its classified tier is \`${activeModel.tier}\`.`
    : '';

  return `## Prompt complexity explanation

**Prompt:** ${escapeMarkdownInline(prompt)}

This looks like a **${analysis.complexity}** prompt.

### Policy
- Policy: ${policy.policyName}
- Strategy: ${policy.strategy}
- Score: ${analysis.score}
- Normalized score: ${analysis.normalizedScore}
- Recommended tier: ${analysis.recommendedTier}

### Dimensions
${dimensions}

### Why
${reasons}${modelNote}`;
}

function renderRecommendationMarkdown(
  prompt: string,
  analysis: AnalysisResult,
  activeModel: ActiveModel | null,
  policy: RoutingPolicy
): string {
  const reasons = analysis.reasons.map(reason => `- ${reason}`).join('\n');
  const dimensions = Object.entries(analysis.dimensions)
    .map(([key, value]) => `- ${key}: ${value}/5`)
    .join('\n');

  let verdict = '';
  if (!activeModel) {
    verdict = `I could not determine the active chat model. Based on the organization policy, a ${analysis.recommendedTier} model is recommended.`;
  } else {
    verdict = compareModelToPrompt(activeModel, analysis);
  }

  return `## Model recommendation

### Why
${verdict}`;
}

function compareModelToPrompt(
  activeModel: ActiveModel,
  analysis: AnalysisResult
): string {
  if (activeModel.tier === 'unknown') {
    return `I could not confidently classify \`${escapeMarkdownInline(
      activeModel.raw
    )}\`, but the recommended tier for this prompt is **${analysis.recommendedTier}**.`;
  }

  if (analysis.triggeredGuardrails.length > 0 && activeModel.tier !== 'premium') {
    return `The current model does not satisfy the organization guardrails. Premium routing is required because of: ${analysis.triggeredGuardrails.join(', ')}.`;
  }

  const tierRank: Record<Exclude<ModelTier, 'unknown'>, number> = {
    fast: 1,
    balanced: 2,
    premium: 3
  };

  const activeRank = tierRank[activeModel.tier];
  const recommendedRank = tierRank[analysis.recommendedTier];

  if (activeRank === recommendedRank) {
    return 'The current model matches the recommended tier for this prompt.';
  }

  if (activeRank > recommendedRank) {
    return 'The current model is stronger than necessary for this prompt, but it is valid and allowed.';
  }

  return 'The current model is weaker than recommended for this prompt.';
}

function clampScore(value: number): number {
  return Math.max(0, Math.min(5, value));
}

function hasAny(text: string, needles: string[]): boolean {
  return needles.some(item => text.includes(item));
}

function countMatches(text: string, needles: string[]): number {
  return needles.reduce((count, needle) => count + (text.includes(needle) ? 1 : 0), 0);
}

function escapeMarkdownInline(value: string): string {
  return value.replace(/[`*_#[\]()]/g, '\\$&');
}