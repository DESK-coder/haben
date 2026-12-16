type ContentOperand = { kind: "name"; value: string } | { kind: "number"; value: string } | { kind: "string" | "array"; bytes: number[] } | { kind: "other" };

function literalBytes(content: string, start: number, collect: boolean): { bytes: number[]; next: number } {
  const bytes: number[] = [];
  let depth = 1;
  let index = start + 1;
  while (index < content.length && depth > 0) {
    const char = content[index++]!;
    if (char === "\\") {
      const escaped = content[index++];
      if (escaped === undefined) break;
      if (/[0-7]/.test(escaped)) {
        const octal =
          escaped +
          (content[index] && /[0-7]/.test(content[index]!) ? content[index++] : "") +
          (content[index] && /[0-7]/.test(content[index]!) ? content[index++] : "");
        if (collect) bytes.push(Number.parseInt(octal, 8) & 255);
      } else if (escaped === "n") {
        if (collect) bytes.push(10);
      } else if (escaped === "r") {
        if (collect) bytes.push(13);
      } else if (escaped === "t") {
        if (collect) bytes.push(9);
      } else if (escaped === "b") {
        if (collect) bytes.push(8);
      } else if (escaped === "f") {
        if (collect) bytes.push(12);
      } else if (escaped === "\r" || escaped === "\n") {
        if (escaped === "\r" && content[index] === "\n") index++;
      } else if (collect) bytes.push(escaped.charCodeAt(0) & 255);
    } else if (char === "(") {
      depth++;
      if (collect) bytes.push(40);
    } else if (char === ")") {
      if (--depth > 0 && collect) bytes.push(41);
    } else if (collect) bytes.push(char.charCodeAt(0) & 255);
  }
  return { bytes, next: index };
}

function hexBytes(content: string, start: number, collect: boolean): { bytes: number[]; next: number } {
  const digits: string[] = [];
  let index = start + 1;
  while (index < content.length && content[index] !== ">") {
    if (collect && !/\s|\0/.test(content[index]!)) digits.push(content[index]!);
    index++;
  }
  if (collect && digits.length % 2) digits.push("0");
  const bytes = Array.from({ length: digits.length / 2 }, (_, offset) => Number.parseInt(`${digits[offset * 2]}${digits[offset * 2 + 1]}`, 16));
  return { bytes, next: Math.min(content.length, index + 1) };
}

function skipInlineImage(content: string, start: number): number {
  const id = /(?:^|\s)ID(?:\s|$)/g;
  id.lastIndex = start;
  const marker = id.exec(content);
  if (!marker) return content.length;
  const dataStart = id.lastIndex;
  let end = content.indexOf("EI", dataStart);
  while (end >= 0) {
    const whitespaceBefore = [0, 9, 10, 12, 13, 32].includes(content.charCodeAt(end - 1));
    const next = content[end + 2];
    const whitespaceAfter = next === undefined || [0, 9, 10, 12, 13, 32].includes(content.charCodeAt(end + 2));
    const delimiterAfter = next !== undefined && "()<>[]{}/%".includes(next);
    if (whitespaceBefore && (whitespaceAfter || delimiterAfter)) return end + 2;
    end = content.indexOf("EI", end + 2);
  }
  return content.length;
}

function addTextOperand(operands: ContentOperand[], arrays: ContentOperand[], bytes: number[]): void {
  const array = arrays.at(-1);
  if (array && "bytes" in array) array.bytes.push(...bytes);
  else operands.push({ kind: "string", bytes });
}

function pruefeTextoperator(
  token: string,
  operands: ContentOperand[],
  schrift: string | undefined,
  pruefeGlyph: ((font: string, bytes: number[]) => boolean) | undefined,
): { schrift: string | undefined; fehlenderGlyph: boolean } {
  if (token === "Tf") {
    const resource = operands.at(-2);
    return { schrift: resource?.kind === "name" ? resource.value : undefined, fehlenderGlyph: false };
  }
  if (!["Tj", "TJ", "'", '"'].includes(token) || !schrift || !pruefeGlyph) return { schrift, fehlenderGlyph: false };
  const shown = operands.at(-1);
  const bytes = shown && "bytes" in shown ? shown.bytes : [];
  return { schrift, fehlenderGlyph: pruefeGlyph(schrift, bytes) };
}

function verschiebeOperand(token: string, operands: ContentOperand[], arrays: ContentOperand[]): void {
  if (/^[-+]?(?:\d*\.\d+|\d+\.?\d*)$/.test(token)) {
    if (!arrays.length) operands.push({ kind: "number", value: token });
  } else {
    operands.length = 0;
    arrays.length = 0;
    if (!["true", "false", "null"].includes(token)) operands.push({ kind: "other" });
  }
}

export function parseContent(content: string, inspectText?: (font: string, bytes: number[]) => boolean): { cmyk: boolean; missingGlyph: boolean } {
  const operands: ContentOperand[] = [];
  const arrays: ContentOperand[] = [];
  let font: string | undefined;
  let cmyk = false;
  let missingGlyph = false;
  let index = 0;
  while (index < content.length) {
    const current = content[index]!;
    if (/\s|\0/.test(current)) {
      index++;
      continue;
    }
    if (current === "%") {
      while (index < content.length && content[index] !== "\n" && content[index] !== "\r") index++;
      continue;
    }
    if (current === "(") {
      const parsed = literalBytes(content, index, inspectText !== undefined);
      addTextOperand(operands, arrays, parsed.bytes);
      index = Math.max(index + 1, parsed.next);
      continue;
    }
    if (current === "<" && content[index + 1] !== "<") {
      const parsed = hexBytes(content, index, inspectText !== undefined);
      addTextOperand(operands, arrays, parsed.bytes);
      index = Math.max(index + 1, parsed.next);
      continue;
    }
    if (current === "/") {
      const start = ++index;
      while (index < content.length && !/[\s\0()[\]<>/%]/.test(content[index]!)) index++;
      operands.push({
        kind: "name",
        value: content.slice(start, index).replace(/#([\da-f]{2})/gi, (_, hex: string) => String.fromCharCode(Number.parseInt(hex, 16))),
      });
      continue;
    }
    if (current === "[") {
      const array: ContentOperand = { kind: "array", bytes: [] };
      operands.push(array);
      arrays.push(array);
      index++;
      continue;
    }
    if (current === "]") {
      arrays.pop();
      index++;
      continue;
    }
    if ((current === "<" && content[index + 1] === "<") || (current === ">" && content[index + 1] === ">")) {
      index += 2;
      continue;
    }
    if ("{}<>".includes(current)) {
      index++;
      continue;
    }

    const start = index;
    while (index < content.length && !/[\s\0()[\]<>/%]/.test(content[index]!)) index++;
    if (index === start) {
      index++;
      continue;
    }
    const token = content.slice(start, index);
    if (token === "BI") {
      index = skipInlineImage(content, index);
      operands.length = 0;
      arrays.length = 0;
      continue;
    }
    if ((token === "k" || token === "K") && operands.slice(-4).length === 4 && operands.slice(-4).every((operand) => operand.kind === "number")) cmyk = true;
    const textOperator = pruefeTextoperator(token, operands, font, inspectText);
    font = textOperator.schrift;
    missingGlyph ||= textOperator.fehlenderGlyph;
    verschiebeOperand(token, operands, arrays);
  }
  return { cmyk, missingGlyph };
}

/** Erkennt CMYK-Farboperatoren, nicht aber Treffer in Kommentaren, Strings oder Inline-Bilddaten. */
export function hatCmykOperator(content: string): boolean {
  return parseContent(content).cmyk;
}
