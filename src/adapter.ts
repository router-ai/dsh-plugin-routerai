// Адаптер маршрута: штатный PiAiAdapter плюс три вещи, нужные RouterAI, —
// подписи моделей в пикере, учёт токенов каждого вызова и человеческие сообщения о деньгах.
import { LlmError } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, LlmModelInfo, PreparedAdapterCall, StreamChunk } from '@deepseek-ai/dsh-llm'
import { PiAiAdapter } from '@deepseek-ai/dsh-llm-pi-ai'
import type { PiAiAdapterOptions } from '@deepseek-ai/dsh-llm-pi-ai'
import type { CallTokens } from './costs.ts'
import { describeProblem } from './failures.ts'
import type { MoneyProblem } from './failures.ts'

export interface RouteObserver {
  /** Подпись модели в пикере или пустая строка. */
  caption(model: string): string
  /** Показывать ли модель в пикере (служебная модель есть в маршруте, но выбирать её не предлагаем). */
  offered(model: string): boolean
  /** Почему модель нельзя вызывать из чата; undefined — можно. Запрос к такой модели не отправляется. */
  blocked(model: string): string | undefined
  /** Завершился вызов модели: сколько токенов он занял. */
  spent(call: GenerateOptions, tokens: CallTokens): void
  /**
   * RouterAI вернул id генерации: по нему доступна фактическая стоимость
   * запроса (`/api/v1/generation`), и расчёт по каталогу можно уточнить.
   */
  billed?(call: GenerateOptions, tokens: CallTokens, generationId: string): void
  /** RouterAI отказал из-за денег. */
  refused(problem: MoneyProblem): void
}

export class RouterAiAdapter extends PiAiAdapter {
  constructor(options: PiAiAdapterOptions, private readonly observer: RouteObserver) {
    super(options)
  }

  override async listModels(provider: string): Promise<readonly LlmModelInfo[]> {
    const listed: LlmModelInfo[] = []
    for (const model of await super.listModels(provider)) {
      if (!this.observer.offered(model.id)) continue
      const caption = this.observer.caption(model.id)
      listed.push(caption === '' ? model : { ...model, description: caption })
    }
    return listed
  }

  override stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    const refusal = this.observer.blocked(options.model)
    if (refusal !== undefined) return this.refuse(refusal)
    return this.watch(options, super.stream(options))
  }

  /** Отказ до обращения к RouterAI: денег не тратит, и повторять такой вызов бессмысленно. */
  // eslint-disable-next-line require-yield
  private async* refuse(reason: string): AsyncGenerator<StreamChunk> {
    throw new LlmError(reason, 'MODEL_UNSUPPORTED')
  }

  /** Агент «замораживает» вызов на шаг через prepareCall — наблюдать нужно и этот путь. */
  override async prepareCall(provider: string, model: string, signal?: AbortSignal): Promise<PreparedAdapterCall> {
    const refusal = this.observer.blocked(model)
    if (refusal !== undefined) throw new LlmError(refusal, 'MODEL_UNSUPPORTED')
    const call = await super.prepareCall(provider, model, signal)
    return { ...call, stream: options => this.watch(options, call.stream(options)) }
  }

  private async* watch(options: GenerateOptions, source: AsyncIterable<StreamChunk>): AsyncGenerator<StreamChunk> {
    let usage: CallTokens | undefined
    try {
      for await (const chunk of source) {
        if (chunk.type === 'usage') {
          usage = chunk.usage
          this.observer.spent(options, chunk.usage)
        } else if (chunk.type === 'finish') {
          if (chunk.reason.kind === 'error') {
            const problem = describeProblem(chunk.reason.failure)
            if (problem !== undefined) {
              this.observer.refused(problem)
              // Код QUOTA harness показывает как нехватку квоты, а не как сбой сети.
              yield { ...chunk, reason: { kind: 'error', failure: { ...chunk.reason.failure, code: 'QUOTA', message: problem.text } } }
              continue
            }
          } else if (usage !== undefined) {
            const id = generationIdOf(chunk)
            if (id !== undefined) this.observer.billed?.(options, usage, id)
          }
        }
        yield chunk
      }
    } catch (error) {
      const problem = error instanceof LlmError
        ? describeProblem({ message: error.message, status: (error as { status?: number }).status })
        : undefined
      if (problem === undefined) throw error
      this.observer.refused(problem)
      throw new LlmError(problem.text, 'QUOTA', { cause: error })
    }
  }
}

/** Id генерации RouterAI из метаданных успешного ответа pi-ai. */
function generationIdOf(chunk: Extract<StreamChunk, { type: 'finish' }>): string | undefined {
  const response = (chunk.replayState as { response?: unknown } | undefined)?.response as
    | { kind?: unknown; responseId?: unknown }
    | undefined
  return response?.kind === 'pi-ai' && typeof response.responseId === 'string' && response.responseId !== ''
    ? response.responseId
    : undefined
}
