export const tiers = ['fast', 'precise'] as const
export type Tier = typeof tiers[number]
export const tierLabels = { fast: '빠름', precise: '정밀' }

export const presets = {
  'claude-code': {
    fast: { model: 'sonnet', label: 'Claude Sonnet' },
    precise: { model: 'opus', label: 'Claude Opus' },
  },
  codex: {
    fast: { model: 'gpt-6.1-terra', label: 'GPT-6.1 Terra', effort: 'medium' },
    precise: { model: 'gpt-6.3-astra', label: 'GPT-6.3 Astra', effort: 'medium' },
  },
} as const

export function savedTier(agent: keyof typeof presets, settings?: { claudeModel: string; codexPreset: Tier }): Tier {
  if (agent === 'codex') return settings?.codexPreset ?? 'fast'
  return settings?.claudeModel === presets['claude-code'].precise.model ? 'precise' : 'fast'
}
