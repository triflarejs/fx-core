/**
 * JSON parser and serializer matching `@turbowarp/json`, which the
 * PenguinMod VM and parser use for project files.
 *
 * Standard JSON stays on the native fast path. The fallback accepts comments,
 * trailing commas, `Infinity`, `-Infinity` and `NaN`; the serializer preserves
 * non-finite numbers instead of turning them into `null`.
 */

function parseLenient(source: string): unknown {
  let index = 0;

  const lineInfo = () => {
    let line = 0;
    let column = 0;
    for (let i = 0; i < index; i++) {
      if (source[i] === '\n') {
        line += 1;
        column = 0;
      } else {
        column += 1;
      }
    }
    return { line: line + 1, column: column + 1 };
  };

  const error = (message: string): never => {
    const { line, column } = lineInfo();
    throw new SyntaxError(`${message} (Line ${line} Column ${column})`);
  };

  const charAt = (position: number): string => {
    if (position >= source.length) error('Unexpected end of input');
    return source[position]!;
  };

  const currentChar = () => charAt(index);
  const next = () => {
    index += 1;
  };

  const expect = (char: string) => {
    if (currentChar() !== char) error(`Expected '${char}' but found '${currentChar()}'`);
    next();
  };

  const peek = (length = 1, offset = 1): string => {
    if (index + offset + length > source.length) return '';
    if (length === 1) return charAt(index + offset);
    let result = '';
    for (let i = 0; i < length; i++) result += charAt(index + offset + i);
    return result;
  };

  const skipWhitespaceAndComments = () => {
    while (true) {
      if (/\s/.test(currentChar())) {
        next();
      } else {
        const next2 = peek(2, 0);
        if (next2 === '//') {
          next();
          next();
          while (currentChar() !== '\n') next();
        } else if (next2 === '/*') {
          next();
          next();
          while (peek(2, 0) !== '*/') next();
          next();
          next();
        } else {
          break;
        }
      }
    }
  };

  const parseString = (): string => {
    expect('"');
    let result = '';
    while (true) {
      const char = currentChar();
      if (char === '"') break;
      if (char === '\\') {
        next();
        switch (currentChar()) {
          case '"':
            result += '"';
            break;
          case '/':
            result += '/';
            break;
          case '\\':
            result += '\\';
            break;
          case 'b':
            result += '\b';
            break;
          case 'f':
            result += '\f';
            break;
          case 'n':
            result += '\n';
            break;
          case 'r':
            result += '\r';
            break;
          case 't':
            result += '\t';
            break;
          case 'u': {
            let hexString = '';
            for (let i = 0; i < 4; i++) {
              next();
              const nextChar = currentChar();
              if (!/[0-9a-f]/i.test(nextChar)) error(`Invalid hex code: ${nextChar}`);
              hexString += nextChar;
            }
            result += String.fromCharCode(Number.parseInt(hexString, 16));
            break;
          }
          default:
            error(`Invalid escape code: \\${currentChar()}`);
        }
      } else {
        result += char;
      }
      next();
    }
    expect('"');
    return result;
  };

  const parseNumber = (): number => {
    if (peek(9, 0) === '-Infinity') {
      for (let i = 0; i < 9; i++) next();
      return -Infinity;
    }
    let number = '';
    while (true) {
      number += currentChar();
      if (/[\d.e+-]/i.test(peek())) next();
      else break;
    }
    next();
    const value = +number;
    if (Number.isNaN(value)) error(`Not a number: ${number}`);
    return value;
  };

  const parseWord = (): unknown => {
    if (peek(4, 0) === 'null') {
      for (let i = 0; i < 4; i++) next();
      return null;
    }
    if (peek(4, 0) === 'true') {
      for (let i = 0; i < 4; i++) next();
      return true;
    }
    if (peek(5, 0) === 'false') {
      for (let i = 0; i < 5; i++) next();
      return false;
    }
    if (peek(8, 0) === 'Infinity') {
      for (let i = 0; i < 8; i++) next();
      return Infinity;
    }
    if (peek(3, 0) === 'NaN') {
      for (let i = 0; i < 3; i++) next();
      return NaN;
    }
    return error(`Unexpected character '${currentChar()}'`);
  };

  const parseValue = (): unknown => {
    skipWhitespaceAndComments();
    const char = currentChar();
    switch (char) {
      case '"':
        return parseString();
      case '{':
        return parseObject();
      case '[':
        return parseList();
      case '0':
      case '1':
      case '2':
      case '3':
      case '4':
      case '5':
      case '6':
      case '7':
      case '8':
      case '9':
      case '-':
        return parseNumber();
      default:
        return parseWord();
    }
  };

  const parseList = (): unknown[] => {
    expect('[');
    skipWhitespaceAndComments();
    const result: unknown[] = [];
    while (true) {
      skipWhitespaceAndComments();
      if (currentChar() === ']') break;
      result.push(parseValue());
      skipWhitespaceAndComments();
      if (currentChar() === ',') next();
      else break;
    }
    expect(']');
    return result;
  };

  const parseObject = (): Record<string, unknown> => {
    expect('{');
    skipWhitespaceAndComments();
    const result: Record<string, unknown> = {};
    while (true) {
      skipWhitespaceAndComments();
      if (currentChar() === '}') break;
      const key = parseString();
      skipWhitespaceAndComments();
      expect(':');
      result[key] = parseValue();
      skipWhitespaceAndComments();
      if (currentChar() === ',') next();
      else break;
    }
    expect('}');
    return result;
  };

  return parseValue();
}

/** Parse project JSON, accepting the extensions supported by `@turbowarp/json`. */
export function parseExtendedJson(source: string): unknown {
  try {
    return JSON.parse(source);
  } catch (error) {
    try {
      return parseLenient(source);
    } catch {
      throw error;
    }
  }
}

/** Serialize project JSON, preserving `Infinity`, `-Infinity` and `NaN`. */
export function stringifyExtendedJson(value: unknown): string {
  if (typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (value === null || value === undefined || typeof value === 'symbol') return 'null';
  if (Array.isArray(value)) return `[${value.map((item) => stringifyExtendedJson(item)).join(',')}]`;
  if (typeof value === 'object') {
    const parts: string[] = [];
    for (const key of Object.keys(value)) {
      const item = (value as Record<string, unknown>)[key];
      if (item === undefined) continue;
      parts.push(`${JSON.stringify(key)}:${stringifyExtendedJson(item)}`);
    }
    return `{${parts.join(',')}}`;
  }
  if (typeof value === 'bigint') throw new TypeError('Can not stringify bigint');
  throw new TypeError(`Can not stringify: ${String(value)}`);
}
