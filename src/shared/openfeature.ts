/**
 * OpenFeature hook shared by the web and server entry points. It is structural: it does not import
 * `@openfeature/*`, so the package has no runtime dependency on OpenFeature. The hook object is what the
 * OpenFeature SDK expects: an object with an `after(hookContext, evaluationDetails)` method.
 */

export type ReportFlag = (flagKey: string, variant: unknown, providerId: string) => void;

export interface HookContextLike {
  flagKey?: string;
}

export interface EvaluationDetailsLike {
  flagKey?: string;
  variant?: string;
  value?: unknown;
}

export function openFeatureHook(report: ReportFlag) {
  return {
    after(hookContext: HookContextLike | undefined, details: EvaluationDetailsLike | undefined): void {
      const flagKey = details?.flagKey || hookContext?.flagKey;
      if (!flagKey) return;
      // Named variant when the provider gives one, otherwise the resolved value.
      const variant = details?.variant !== undefined && details.variant !== '' ? details.variant : details?.value;
      report(flagKey, variant, 'openfeature');
    },
  };
}
