export interface FocusedPolicy {
  readonly FOCUSED_POLICY: string;
  focusedDescription(description: string): string;
  focusedTaskPrompt(prompt: string): string;
  focusedMonitorPrompt(instruction: string, recipient: string): string;
}
export declare function createFocusedPolicy(communicationPolicy: string): FocusedPolicy;
export declare const FOCUSED_POLICY: string;
export declare function focusedDescription(description: string): string;
export declare function focusedTaskPrompt(prompt: string): string;
export declare function focusedMonitorPrompt(instruction: string, recipient: string): string;
