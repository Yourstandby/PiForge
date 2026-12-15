import type {
  ForgetInput,
  MemoryType,
  ObserveInput,
  RecallHit,
  RecallInput,
  ReflectGroup,
  ReflectInput,
  RememberInput,
} from "./types.ts";

export interface MemoryBackend {
  remember(input: RememberInput): Promise<{ id: string; type: MemoryType }>;
  recall(input: RecallInput): Promise<RecallHit[]>;
  observe(
    input: ObserveInput
  ): Promise<{ observationId: string } | { deduplicated: true }>;
  forget(input: ForgetInput): Promise<{ deleted: number }>;
  reflect(input: ReflectInput): Promise<ReflectGroup[]>;
  health(): Promise<{ ok: boolean; backend: string; detail?: string }>;
  close?(): Promise<void>;
}
