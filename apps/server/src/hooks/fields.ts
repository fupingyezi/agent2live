import { StringDecoder } from 'node:string_decoder'

export type HookFieldName =
  | 'hook_event_name'
  | 'session_id'
  | 'prompt_id'
  | 'turn_id'
  | 'tool_name'
  | 'tool_use_id'
  | 'notification_type'
  | 'cwd'

export type HookFields = Partial<Record<HookFieldName, string>>

const FIELD_LIMITS: Record<HookFieldName, number> = {
  hook_event_name: 64,
  session_id: 256,
  prompt_id: 256,
  turn_id: 256,
  tool_name: 256,
  tool_use_id: 256,
  notification_type: 128,
  cwd: 4096
}

const FIELD_NAMES = new Set<string>(Object.keys(FIELD_LIMITS))
const MAX_KEY_CHARS = 128
const MAX_TOTAL_BYTES = 8 * 1024 * 1024

type ParserState =
  | 'start'
  | 'keyOrEnd'
  | 'key'
  | 'colon'
  | 'value'
  | 'stringValue'
  | 'skipString'
  | 'skipNested'
  | 'skipPrimitive'
  | 'afterValue'
  | 'done'

const SIMPLE_ESCAPES: Record<string, string> = {
  '"': '"',
  '\\': '\\',
  '/': '/',
  b: '\b',
  f: '\f',
  n: '\n',
  r: '\r',
  t: '\t'
}

class FieldParser {
  private state: ParserState = 'start'
  private currentKey = ''
  private keyOverflow = false
  private currentValue = ''
  private valueOverflow = false
  private escaped = false
  private unicode: string | null = null
  private nestedDepth = 0
  private nestedInString = false
  private nestedEscaped = false
  private readonly fields: HookFields = {}

  get done(): boolean {
    return this.state === 'done'
  }

  push(text: string): void {
    for (const char of text) {
      if (this.state === 'done') return
      this.consume(char)
    }
  }

  result(): HookFields | null {
    return this.state === 'done' ? this.fields : null
  }

  private consume(char: string): void {
    const code = char.charCodeAt(0)
    switch (this.state) {
      case 'start':
        this.consumeStart(char, code)
        return
      case 'keyOrEnd':
        this.consumeKeyOrEnd(char, code)
        return
      case 'key':
        this.consumeKeyChar(char)
        return
      case 'colon':
        this.consumeColon(char, code)
        return
      case 'value':
        this.consumeValue(char, code)
        return
      case 'stringValue':
        this.consumeStringValueChar(char)
        return
      case 'skipString':
        this.consumeSkipString(char)
        return
      case 'skipNested':
        this.consumeNested(char)
        return
      case 'skipPrimitive':
        this.consumeSkipPrimitive(char)
        return
      case 'afterValue':
        this.consumeAfterValue(char, code)
        return
    }
  }

  private consumeStart(char: string, code: number): void {
    if (isWhitespace(code)) return
    if (char !== '{') throw new Error('root must be an object')
    this.state = 'keyOrEnd'
  }

  private consumeKeyOrEnd(char: string, code: number): void {
    if (isWhitespace(code)) return
    if (char === '}') {
      this.state = 'done'
      return
    }
    if (char !== '"') throw new Error('expected key')
    this.currentKey = ''
    this.keyOverflow = false
    this.escaped = false
    this.unicode = null
    this.state = 'key'
  }

  private consumeColon(char: string, code: number): void {
    if (isWhitespace(code)) return
    if (char !== ':') throw new Error('expected colon')
    this.state = 'value'
  }

  private consumeValue(char: string, code: number): void {
    if (isWhitespace(code)) return
    this.consumeValueStart(char)
  }

  private consumeSkipString(char: string): void {
    if (this.escaped) {
      this.escaped = false
      return
    }
    if (char === '\\') {
      this.escaped = true
      return
    }
    if (char === '"') this.state = 'afterValue'
  }

  private consumeSkipPrimitive(char: string): void {
    if (char === ',') {
      this.state = 'keyOrEnd'
      return
    }
    if (char === '}') this.state = 'done'
  }

  private consumeAfterValue(char: string, code: number): void {
    if (isWhitespace(code)) return
    if (char === ',') {
      this.state = 'keyOrEnd'
      return
    }
    if (char === '}') {
      this.state = 'done'
      return
    }
    throw new Error('expected separator')
  }

  private consumeKeyChar(char: string): void {
    const token = this.nextStringToken(char)
    if (token.done) {
      this.state = 'colon'
      return
    }
    if (token.value === null || this.keyOverflow) return
    if (this.currentKey.length >= MAX_KEY_CHARS) {
      this.keyOverflow = true
      this.currentKey = ''
      return
    }
    this.currentKey += token.value
  }

  private consumeStringValueChar(char: string): void {
    const token = this.nextStringToken(char)
    if (token.done) {
      this.finishValue()
      return
    }
    if (token.value === null || this.valueOverflow) return
    const key = this.currentKey as HookFieldName
    if (this.currentValue.length >= FIELD_LIMITS[key]) {
      this.valueOverflow = true
      this.currentValue = ''
      return
    }
    this.currentValue += token.value
  }

  private nextStringToken(char: string): { done: true } | { done: false; value: string | null } {
    if (this.unicode !== null) {
      this.unicode += char
      if (this.unicode.length < 4) return { done: false, value: null }
      if (!/^[0-9a-fA-F]{4}$/.test(this.unicode)) throw new Error('invalid unicode escape')
      const value = String.fromCharCode(Number.parseInt(this.unicode, 16))
      this.unicode = null
      return { done: false, value }
    }
    if (this.escaped) {
      this.escaped = false
      if (char === 'u') {
        this.unicode = ''
        return { done: false, value: null }
      }
      const mapped = SIMPLE_ESCAPES[char]
      if (mapped === undefined) throw new Error('invalid escape')
      return { done: false, value: mapped }
    }
    if (char === '\\') {
      this.escaped = true
      return { done: false, value: null }
    }
    if (char === '"') return { done: true }
    return { done: false, value: char }
  }

  private consumeValueStart(char: string): void {
    if (char === '"') {
      const wanted = FIELD_NAMES.has(this.currentKey) && !this.keyOverflow
      if (wanted) {
        this.currentValue = ''
        this.valueOverflow = false
        this.escaped = false
        this.unicode = null
        this.state = 'stringValue'
      } else {
        this.escaped = false
        this.state = 'skipString'
      }
      return
    }
    if (char === '{' || char === '[') {
      this.nestedDepth = 1
      this.nestedInString = false
      this.nestedEscaped = false
      this.state = 'skipNested'
      return
    }
    if (char === '-' || (char >= '0' && char <= '9') || char === 't' || char === 'f' || char === 'n') {
      this.state = 'skipPrimitive'
      return
    }
    throw new Error('unexpected value')
  }

  private finishValue(): void {
    if (!this.valueOverflow && FIELD_NAMES.has(this.currentKey)) {
      this.fields[this.currentKey as HookFieldName] = this.currentValue
    }
    this.currentKey = ''
    this.currentValue = ''
    this.state = 'afterValue'
  }

  private consumeNested(char: string): void {
    if (this.nestedInString) {
      if (this.nestedEscaped) {
        this.nestedEscaped = false
        return
      }
      if (char === '\\') {
        this.nestedEscaped = true
        return
      }
      if (char === '"') this.nestedInString = false
      return
    }
    if (char === '"') {
      this.nestedInString = true
      return
    }
    if (char === '{' || char === '[') {
      this.nestedDepth += 1
      return
    }
    if (char === '}' || char === ']') {
      this.nestedDepth -= 1
      if (this.nestedDepth === 0) this.state = 'afterValue'
    }
  }
}

function isWhitespace(code: number): boolean {
  return code === 0x20 || code === 0x0a || code === 0x0d || code === 0x09
}

/** 流式提取顶层字符串字段，跳过任意大的嵌套值与未知字段，内存只保留白名单值。 */
export async function readHookFields(stream: AsyncIterable<Buffer | string>): Promise<HookFields | null> {
  const decoder = new StringDecoder('utf8')
  const parser = new FieldParser()
  let total = 0
  let exceeded = false
  try {
    for await (const chunk of stream) {
      const buffer = typeof chunk === 'string' ? Buffer.from(chunk) : chunk
      total += buffer.length
      if (exceeded) continue
      if (total > MAX_TOTAL_BYTES) {
        exceeded = true
        continue
      }
      if (!parser.done) parser.push(decoder.write(buffer))
    }
    if (exceeded) return null
    if (!parser.done) parser.push(decoder.end())
  } catch {
    return null
  }
  return parser.result()
}
