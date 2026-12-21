/**
 * Triflare Fx decompiler: Scratch 3 / PenguinMod project JSON -> `.tfx` source.
 *
 * This is the inverse of `compiler.js`. It leans on the same catalog (reverse
 * opcode lookup) so the two stay in sync.
 */
import { CATALOG, BY_OPCODE } from './catalog.js';
import type { Catalog, ProjectBlock, ProjectJson, ProjectTarget } from './types.js';

export interface DecompileOptions {
  /** Prefix prepended to asset paths (`costumes/`, a CDN URL, ...). */
  assetPrefix?: string;
  /** Extra catalog entries, e.g. from vendored extensions. */
  catalog?: Catalog;
}

const MENU_OPCODES = new Set([
  'motion_goto_menu',
  'motion_glideto_menu',
  'motion_pointtowards_menu',
  'sensing_touchingobjectmenu',
  'sensing_distancetomenu',
  'sensing_keyoptions',
  'looks_costume',
  'looks_backdrops',
  'sound_sounds_menu',
  'control_create_clone_of_menu',
  'control_stop_sprite_menu',
  'sensing_of_object_menu',
  'sensing_fulltouchingobjectmenu',
  'sensing_touchingobjectmenusprites',
  'sensing_scrolldirections',
  'sensing_fingeroptions',
  'looks_changeVisibilityOfSprite_menu',
  'looks_getOtherSpriteVisible_menu',
  'looks_getinput_menu',
  'pen_menu_colorParam',
]);

const BINARY_OPCODES: Record<string, string> = {
  operator_add: '+',
  operator_subtract: '-',
  operator_multiply: '*',
  operator_divide: '/',
  operator_mod: '%',
  operator_gt: '>',
  operator_lt: '<',
  operator_equals: '==',
  operator_and: 'and',
  operator_or: 'or',
};

const LIST_OPCODE_METHOD: Record<string, { method: string; inputs: string[] }> = {
  data_addtolist: { method: 'push', inputs: ['ITEM'] },
  data_insertatlist: { method: 'insert', inputs: ['INDEX', 'ITEM'] },
  data_replaceitemoflist: { method: 'replace', inputs: ['INDEX', 'ITEM'] },
  data_deleteoflist: { method: 'deleteAt', inputs: ['INDEX'] },
  data_deletealloflist: { method: 'deleteAll', inputs: [] },
  data_showlist: { method: 'show', inputs: [] },
  data_hidelist: { method: 'hide', inputs: [] },
  data_itemoflist: { method: 'itemAt', inputs: ['INDEX'] },
  data_itemnumoflist: { method: 'itemNumber', inputs: ['ITEM'] },
  data_lengthoflist: { method: 'length', inputs: [] },
  data_listcontainsitem: { method: 'contains', inputs: ['ITEM'] },
};

const SAFE_TEMP_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

const RESERVED_NAMES = new Set([
  'and',
  'cloud',
  'delete',
  'else',
  'expect',
  'false',
  'forever',
  'function',
  'if',
  'let',
  'list',
  'not',
  'null',
  'or',
  'partial',
  'repeat',
  'return',
  'returning',
  'runtime',
  'sprite',
  'stage',
  'test',
  'thread',
  'true',
  'warp',
  'when',
  'while',
]);

/** Turn a Scratch variable or list name into a valid Fx identifier. */
function sanitizeIdentifier(raw: unknown): string {
  let name = '';
  for (const ch of String(raw ?? '')) {
    if (/\s/.test(ch)) continue;
    name += /[A-Za-z0-9_$]/.test(ch) ? ch : '_';
  }
  if (!name) name = 'v';
  if (/^[0-9$]/.test(name)) name = `_${name}`;
  if (RESERVED_NAMES.has(name)) name = `_${name}`;
  return name;
}

/** Pick a valid identifier that does not collide with an existing name. */
function uniqueIdentifier(raw: unknown, used: Set<string>): string {
  const base = sanitizeIdentifier(raw);
  let name = base;
  let suffix = 2;
  while (used.has(name)) name = `${base}_${suffix++}`;
  used.add(name);
  return name;
}

function escapeString(value: unknown): string {
  return String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');
}

function numberText(value: unknown): string {
  const n = Number(value);
  if (Number.isFinite(n) && String(n) === String(value)) return String(value);
  return String(value);
}

/** Reverse lookup for a merged catalog: opcode -> canonical catalog name. */
function buildByOpcode(catalog: Catalog): Map<string, string> {
  const map = new Map<string, string>();
  for (const [name, entry] of Object.entries(catalog)) {
    if (entry.opcode && !map.has(entry.opcode)) map.set(entry.opcode, name);
  }
  return map;
}

class Decompiler {
  project: ProjectJson;
  assetPrefix: string;
  catalog: Catalog;
  byOpcode: Map<string, string>;
  returningProccodes: Set<string>;
  variableNames: Map<ProjectTarget, Map<string, string>>;
  stageTarget: ProjectTarget | null;
  target!: ProjectTarget;

  constructor(project: ProjectJson, options: DecompileOptions = {}) {
    this.project = project;
    this.assetPrefix = options.assetPrefix || '';
    // Extension entries come from `loadExtensions`, so projects that use
    // extensions decompile into real calls instead of "unsupported block".
    this.catalog = options.catalog ? { ...CATALOG, ...options.catalog } : CATALOG;
    this.byOpcode = options.catalog ? buildByOpcode(this.catalog) : BY_OPCODE;
    this.returningProccodes = new Set<string>();
    this.variableNames = new Map<ProjectTarget, Map<string, string>>();
    this.stageTarget = project.targets.find((t) => t.isStage) || null;
    this.buildVariableNames();
    for (const target of project.targets) {
      for (const block of Object.values(target.blocks)) {
        if (
          block.opcode === 'procedures_call' &&
          block.mutation &&
          (block.mutation.returns === 'true' || block.mutation.return)
        ) {
          this.returningProccodes.add(block.mutation.proccode as string);
        }
        if (block.opcode === 'procedures_definition' || block.opcode === 'procedures_definition_return') {
          const proto = target.blocks[firstOf(block.inputs.custom_block)];
          const proccode = proto && proto.mutation && proto.mutation.proccode;
          if (
            proccode &&
            (block.opcode === 'procedures_definition_return' ||
              (proto.mutation && proto.mutation.returns === 'true') ||
              stackHasReturn(target, block.next))
          )
            this.returningProccodes.add(proccode);
        }
      }
    }
  }

  buildVariableNames(): void {
    const globals = new Set<string>();
    if (this.stageTarget) {
      this.variableNames.set(this.stageTarget, this.assignTargetNames(this.stageTarget, globals));
    }
    for (const target of this.project.targets) {
      if (target === this.stageTarget) continue;
      this.variableNames.set(target, this.assignTargetNames(target, new Set(globals)));
    }
  }

  assignTargetNames(target: ProjectTarget, used: Set<string>): Map<string, string> {
    const map = new Map<string, string>();
    for (const table of [target.variables, target.lists]) {
      for (const [id, desc] of Object.entries(table || {}) as Array<[string, any]>) {
        map.set(id, uniqueIdentifier(desc ? desc[0] : '', used));
      }
    }
    return map;
  }

  /** Resolve a Scratch variable/list field to its safe Fx identifier. */
  variableName(field: any): string {
    if (Array.isArray(field)) {
      const id = field[1];
      if (id != null) {
        const own = this.variableNames.get(this.target);
        if (own?.has(String(id))) return own.get(String(id)) as string;
        if (this.stageTarget) {
          const global = this.variableNames.get(this.stageTarget);
          if (global?.has(String(id))) return global.get(String(id)) as string;
        }
        for (const map of this.variableNames.values()) {
          if (map.has(String(id))) return map.get(String(id)) as string;
        }
      }
      return sanitizeIdentifier(field[0]);
    }
    return sanitizeIdentifier(field);
  }

  renderExpression(value: any): any {
    if (value == null) return '""';
    if (!Array.isArray(value)) return this.renderBlock(value);
    const type = value[0];
    switch (type) {
      case 1:
      case 3:
        return this.renderInputRef(value[1]);
      case 2:
        return this.renderInputRef(value[1]);
      case 4:
      case 5:
      case 6:
      case 7:
        return numberText(value[1]);
      case 8:
        return numberText(value[1]);
      case 9:
        return `"${escapeString(value[1])}"`;
      case 10:
        return `"${escapeString(value[1])}"`;
      case 11:
        return `"${escapeString(value[1])}"`;
      case 12:
        return String(value[1]);
      case 13:
        return String(value[1]);
      default:
        return '0';
    }
  }

  renderInputRef(ref: any): any {
    if (Array.isArray(ref)) return this.renderExpression(ref);
    if (ref == null) return '0';
    return this.renderBlock(ref);
  }

  inputLiteralString(ref: any): string | null {
    if (!Array.isArray(ref)) return null;
    if (ref[0] === 1) {
      const inner = ref[1];
      if (Array.isArray(inner) && inner[0] === 10) return String(inner[1]);
    }
    return null;
  }

  inputLiteralNumber(ref: any): number | null {
    if (!Array.isArray(ref) || ref[0] !== 1) return null;
    const inner = ref[1];
    if (!Array.isArray(inner)) return null;
    if (![4, 5, 6, 7, 8, 10].includes(inner[0])) return null;
    const value = Number(inner[1]);
    return Number.isFinite(value) ? value : null;
  }

  inputVariableRef(ref: any): { name: string; id: string | null } | null {
    if (!Array.isArray(ref)) return null;
    if (ref[0] !== 3 && ref[0] !== 1) return null;
    const inner = ref[1];
    if (Array.isArray(inner) && inner[0] === 12) {
      return {
        name: String(inner[1]),
        id: inner[2] != null ? String(inner[2]) : null,
      };
    }
    if (typeof inner === 'string') {
      const block = this.target.blocks[inner];
      if (block && block.opcode === 'data_variable' && Array.isArray(block.fields?.VARIABLE)) {
        return {
          name: String(block.fields.VARIABLE[0]),
          id: block.fields.VARIABLE[1] != null ? String(block.fields.VARIABLE[1]) : null,
        };
      }
    }
    return null;
  }

  inputBlock(ref: any): ProjectBlock | null {
    if (!Array.isArray(ref)) return null;
    if ((ref[0] === 3 || ref[0] === 2) && typeof ref[1] === 'string') return this.target.blocks[ref[1]] ?? null;
    return null;
  }

  sameVariableInput(ref: any, field: any): boolean {
    const variable = this.inputVariableRef(ref);
    if (!variable || !Array.isArray(field)) return false;
    const id = field[1] != null ? String(field[1]) : null;
    if (id && variable.id) return id === variable.id;
    return String(field[0]) === variable.name;
  }

  jsonMember(base: string, key: string): string {
    return /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key) ? `${base}.${key}` : `${base}["${escapeString(key)}"]`;
  }

  renderJsonBase(ref: any): string | null {
    const variable = this.inputVariableRef(ref);
    if (variable) return this.variableName([variable.name, variable.id]);
    const block = this.inputBlock(ref);
    if (block) return this.renderJsonAccess(block);
    return null;
  }

  renderJsonAccess(block: ProjectBlock): string | null {
    if (block.opcode === 'json_get') {
      const key = this.inputLiteralString(block.inputs?.item);
      if (key == null) return null;
      const base = this.renderJsonBase(block.inputs?.json);
      if (base == null) return null;
      return this.jsonMember(base, key);
    }
    if (block.opcode === 'json_arrayGet') {
      const index = this.inputLiteralNumber(block.inputs?.item);
      if (index == null) return null;
      const base = this.renderJsonBase(block.inputs?.json);
      if (base == null) return null;
      return `${base}[${numberText(index)}]`;
    }
    return null;
  }

  renderJsonAssignStatement(block: ProjectBlock, pad: string): string | null {
    const field = block.fields?.VARIABLE;
    if (!Array.isArray(field)) return null;
    const valueBlock = this.inputBlock(block.inputs?.VALUE);
    if (!valueBlock) return null;
    const variableName = this.variableName(field);
    if (valueBlock.opcode === 'json_set') {
      const key = this.inputLiteralString(valueBlock.inputs?.item);
      if (key == null) return null;
      if (!this.sameVariableInput(valueBlock.inputs?.json, field)) return null;
      return `${pad}${this.jsonMember(variableName, key)} = ${this.renderExpression(valueBlock.inputs?.value)};`;
    }
    if (valueBlock.opcode === 'json_arraySet') {
      const pos = this.inputLiteralNumber(valueBlock.inputs?.pos);
      if (pos == null) return null;
      if (!this.sameVariableInput(valueBlock.inputs?.json, field)) return null;
      return `${pad}${variableName}[${numberText(pos)}] = ${this.renderExpression(valueBlock.inputs?.item)};`;
    }
    if (valueBlock.opcode === 'json_delete') {
      const key = this.inputLiteralString(valueBlock.inputs?.item);
      if (key == null) return null;
      if (!this.sameVariableInput(valueBlock.inputs?.json, field)) return null;
      return `${pad}delete ${this.jsonMember(variableName, key)};`;
    }
    if (valueBlock.opcode === 'json_arrayDelete') {
      const pos = this.inputLiteralNumber(valueBlock.inputs?.item);
      if (pos == null) return null;
      if (!this.sameVariableInput(valueBlock.inputs?.json, field)) return null;
      return `${pad}delete ${variableName}[${numberText(pos)}];`;
    }
    return null;
  }

  renderBlock(id: string): any {
    const block = this.target.blocks[id];
    if (!block) return '0';

    if (MENU_OPCODES.has(block.opcode)) {
      const field = Object.values(block.fields || {})[0];
      return field ? `"${escapeString(field[0])}"` : '""';
    }
    // Extension menus are shadow blocks the catalog never describes; their
    // chosen option is the only thing worth emitting.
    if (block.shadow) {
      const field = Object.values(block.fields || {})[0];
      if (field) return `"${escapeString(field[0])}"`;
    }
    if (block.opcode === 'data_variable') return this.variableName(block.fields.VARIABLE);
    if (block.opcode === 'data_listcontents') return this.variableName(block.fields.LIST);
    if (block.opcode === 'fxTempVars_getThreadVariable') {
      const name = this.tempVarName(block);
      if (name != null && SAFE_TEMP_NAME.test(name)) return `$${name}`;
    }
    if (block.opcode === 'fxTempVars_getRuntimeVariable') {
      const name = this.tempVarName(block);
      if (name != null && SAFE_TEMP_NAME.test(name)) return `$$${name}`;
    }
    const jsonAccess = this.renderJsonAccess(block);
    if (jsonAccess != null) return jsonAccess;
    if (Object.prototype.hasOwnProperty.call(LIST_OPCODE_METHOD, block.opcode)) {
      const { method, inputs } = LIST_OPCODE_METHOD[block.opcode];
      const listName = this.variableName(block.fields.LIST);
      const args = inputs.map((input) => this.renderExpression(block.inputs[input]));
      return `${listName}.${method}(${args.join(', ')})`;
    }
    if (block.opcode === 'argument_reporter_string_number' || block.opcode === 'argument_reporter_boolean') {
      const value = block.fields.VALUE ? block.fields.VALUE[0] : '';
      // TurboWarp/PenguinMod encode a few "PenguinMod" reporters as modified
      // argument reporters; see docs.turbowarp.org/blocks and the VM compiler.
      const magic: Record<string, string> = {
        'last key pressed': 'pm.lastKeyPressed()',
        'is compiled?': 'pm.isCompiled()',
        'is penguinmod?': 'pm.isPenguinMod()',
      };
      return magic[String(value)] || value;
    }
    if (block.opcode === 'procedures_call') {
      return this.renderProcedureCall(block);
    }
    if (block.opcode === 'operator_equals') {
      const left = this.inputLiteralString(block.inputs?.OPERAND1);
      const right = this.inputLiteralString(block.inputs?.OPERAND2);
      if (right === 'true' && (left === 'true' || left === 'false')) return left;
    }
    if (Object.prototype.hasOwnProperty.call(BINARY_OPCODES, block.opcode)) {
      const left = this.renderExpression(block.inputs.OPERAND1 || block.inputs.NUM1);
      const right = this.renderExpression(block.inputs.OPERAND2 || block.inputs.NUM2);
      return `(${left} ${BINARY_OPCODES[block.opcode]} ${right})`;
    }
    if (block.opcode === 'operator_not') {
      return `(not ${this.renderExpression(block.inputs.OPERAND)})`;
    }

    const name = this.byOpcode.get(block.opcode);
    if (name) return this.renderCatalogCall(name, block);
    return `/* unknown ${block.opcode} */`;
  }

  renderCatalogCall(name: string, block: ProjectBlock): any {
    const entry = this.catalog[name];
    const args = [];
    for (const key of Object.keys(entry.fields || {})) {
      const field = block.fields[key];
      if (field) args.push(`"${escapeString(field[0])}"`);
    }
    for (const [inputName, spec] of Object.entries(entry.inputs || {})) {
      if (spec.type === 'substack') continue;
      if (spec.type === 'variable' || spec.type === 'list') {
        const field = (block.fields || {})[inputName];
        args.push(field ? this.variableName(field) : '0');
        continue;
      }
      args.push(this.renderExpression(block.inputs[inputName]));
    }
    return `${name}(${args.join(', ')})`;
  }

  renderProcedureCall(block: ProjectBlock): any {
    const mutation = block.mutation || {};
    const proccode = mutation.proccode || '';
    const name = proccode.split(' ')[0];
    const ids: string[] = mutation.argumentids ? JSON.parse(mutation.argumentids as string) : [];
    const args = ids.map((argId: string) => this.renderExpression(block.inputs[argId]));
    return `${name}(${args.join(', ')})`;
  }

  // ---------------------------------------------------------- statements

  /** Source text attached to a block as an editor comment. */
  blockCommentText(block: ProjectBlock): string {
    const commentId = block?.comment;
    if (commentId == null) return '';
    const comment = (this.target.comments || {})[String(commentId)] as any;
    return comment && typeof comment.text === 'string' ? comment.text : '';
  }

  renderStack(firstId: string | null | undefined, indent: number): string {
    const lines = [];
    const pad = '    '.repeat(indent);
    let id = firstId;
    while (id) {
      const block = this.target.blocks[id];
      if (!block) break;
      const comment = this.blockCommentText(block);
      const rendered = this.renderStatement(block, indent);
      if (rendered) {
        const prefix = comment ? `${renderSourceComment(comment, pad)}\n` : '';
        lines.push(prefix + rendered);
      }
      id = block.next;
    }
    return lines.filter(Boolean).join('\n');
  }

  /** Literal name stored in a temporary-variable block's VAR input. */
  tempVarName(block: ProjectBlock): string | null {
    const raw = (block.inputs || {}).VAR;
    const inner = Array.isArray(raw) ? raw[1] : null;
    if (!Array.isArray(inner) || ![4, 5, 6, 7, 8, 9, 10, 11].includes(inner[0])) return null;
    return inner[1] == null ? null : String(inner[1]);
  }

  /** Render set/change on a temporary variable, with sugar when the name is safe. */
  renderTempVarAssign(block: ProjectBlock, pad: string, prefix: string, op: string, catalogName: string): any {
    const name = this.tempVarName(block);
    const value = this.renderExpression(block.inputs.STRING ?? block.inputs.NUM);
    if (name != null && SAFE_TEMP_NAME.test(name)) return `${pad}${prefix}${name} ${op} ${value};`;
    const input = this.renderExpression(block.inputs.VAR);
    return `${pad}tempvars.${catalogName}(${input}, ${value});`;
  }

  renderStatement(block: ProjectBlock, indent: number): any {
    const pad = '    '.repeat(indent);
    const sub = (firstId: string | null | undefined) => {
      if (!firstId) return '';
      const body = this.renderStack(firstId, indent + 1);
      return body ? `\n${body}` : '';
    };

    switch (block.opcode) {
      case 'data_setvariableto': {
        const jsonStatement = this.renderJsonAssignStatement(block, pad);
        if (jsonStatement != null) return jsonStatement;
        return `${pad}${this.variableName(block.fields.VARIABLE)} = ${this.renderExpression(block.inputs.VALUE)};`;
      }
      case 'data_changevariableby':
        return `${pad}${this.variableName(block.fields.VARIABLE)} += ${this.renderExpression(block.inputs.VALUE)};`;
      case 'control_if': {
        const cond = this.renderExpression(block.inputs.CONDITION);
        return `${pad}if (${stripParen(cond)}) {${sub(firstOf(block.inputs.SUBSTACK))}\n${pad}}`;
      }
      case 'control_if_else': {
        const cond = this.renderExpression(block.inputs.CONDITION);
        return `${pad}if (${stripParen(cond)}) {${sub(firstOf(block.inputs.SUBSTACK))}\n${pad}} else {${sub(firstOf(block.inputs.SUBSTACK2))}\n${pad}}`;
      }
      case 'control_forever':
        return `${pad}control.forever {${sub(firstOf(block.inputs.SUBSTACK))}\n${pad}}`;
      case 'control_repeat':
        return `${pad}repeat (${this.renderExpression(block.inputs.TIMES)}) {${sub(firstOf(block.inputs.SUBSTACK))}\n${pad}}`;
      case 'control_repeat_until':
        return `${pad}control.repeatUntil(${stripParen(this.renderExpression(block.inputs.CONDITION))}) {${sub(firstOf(block.inputs.SUBSTACK))}\n${pad}}`;
      case 'control_wait_until':
        return `${pad}control.waitUntil(${stripParen(this.renderExpression(block.inputs.CONDITION))});`;
      case 'procedures_return':
        return `${pad}return ${this.renderExpression(block.inputs.return ?? block.inputs.VALUE)};`;
      case 'procedures_set': {
        const param = this.target.blocks[firstOf(block.inputs?.PARAM)];
        const name = param?.fields?.VALUE ? String(param.fields.VALUE[0]) : '';
        return `${pad}procedures.set("${escapeString(name)}", ${this.renderExpression(block.inputs?.VALUE)});`;
      }
      case 'procedures_call':
        return `${pad}${this.renderProcedureCall(block)};`;
      case 'control_stop':
        return `${pad}control.stop("${block.fields.STOP_OPTION[0]}");`;
      case 'fxTempVars_setThreadVariable':
        return this.renderTempVarAssign(block, pad, '$', '=', 'setThread');
      case 'fxTempVars_changeThreadVariable':
        return this.renderTempVarAssign(block, pad, '$', '+=', 'changeThread');
      case 'fxTempVars_setRuntimeVariable':
        return this.renderTempVarAssign(block, pad, '$$', '=', 'setRuntime');
      case 'fxTempVars_changeRuntimeVariable':
        return this.renderTempVarAssign(block, pad, '$$', '+=', 'changeRuntime');
      default: {
        if (Object.prototype.hasOwnProperty.call(LIST_OPCODE_METHOD, block.opcode)) {
          const { method, inputs } = LIST_OPCODE_METHOD[block.opcode];
          const listName = this.variableName(block.fields.LIST);
          const args = inputs.map((input) => this.renderExpression(block.inputs[input]));
          return `${pad}${listName}.${method}(${args.join(', ')});`;
        }
        const name = this.byOpcode.get(block.opcode);
        if (!name) return `${pad}// unsupported block ${block.opcode}`;
        const entry = this.catalog[name];
        const substacks = Object.entries(entry.inputs || {})
          .filter(([, spec]) => spec.type === 'substack')
          .map(([input]) => input);
        if (substacks.length === 0) return `${pad}${this.renderCatalogCall(name, block)};`;
        const primary = firstOf(block.inputs[substacks[0]]);
        const alternate = substacks[1] ? firstOf(block.inputs[substacks[1]]) : null;
        const otherwise = alternate ? ` else {${sub(firstOf(block.inputs[substacks[1]]))}\n${pad}}` : '';
        return `${pad}${this.renderCatalogCall(name, block)} {${sub(primary)}${otherwise}\n${pad}}`;
      }
    }
  }

  renderHat(block: ProjectBlock, indent: number): any {
    const pad = '';
    void indent;
    const body = (firstId: string | null | undefined) => this.renderStack(firstId, 1);
    switch (block.opcode) {
      case 'event_whenflagclicked':
        return `${pad}when greenFlag {\n${body(block.next)}\n}`;
      case 'event_whenkeypressed': {
        const key = block.fields.KEY_OPTION ? block.fields.KEY_OPTION[0] : 'space';
        return `${pad}when keyPressed("${escapeString(key)}") {\n${body(block.next)}\n}`;
      }
      case 'event_whenthisspriteclicked':
        return `${pad}when spriteClicked {\n${body(block.next)}\n}`;
      case 'event_whenstageclicked':
        return `${pad}when stageClicked {\n${body(block.next)}\n}`;
      case 'control_start_as_clone':
        return `${pad}when cloneStart {\n${body(block.next)}\n}`;
      case 'event_whenbroadcastreceived':
        return `${pad}when broadcast("${escapeString(block.fields.BROADCAST_OPTION[0])}") {\n${body(block.next)}\n}`;
      case 'event_whenbackdropswitchesto':
        return `${pad}when backdropSwitchesTo("${escapeString(block.fields.BACKDROP[0])}") {\n${body(block.next)}\n}`;
      case 'event_whengreaterthan': {
        const option = String((block.fields.WHENGREATERTHANMENU || ['LOUDNESS'])[0]).toLowerCase();
        const kind = option === 'timer' ? 'timerGreaterThan' : 'loudnessGreaterThan';
        return `${pad}when ${kind}(${this.renderExpression(block.inputs.VALUE)}) {\n${body(block.next)}\n}`;
      }
      case 'event_always':
        return `${pad}when always {\n${body(block.next)}\n}`;
      case 'event_whenanything':
        return `${pad}when whenAnything(${this.renderExpression(block.inputs.ANYTHING)}) {\n${body(block.next)}\n}`;
      case 'event_whenjavascript':
        return `${pad}when whenJavaScript(${this.renderExpression(block.inputs.JS)}) {\n${body(block.next)}\n}`;
      case 'event_whenkeyhit':
        return `${pad}when whenKeyHit("${escapeString((block.fields.KEY_OPTION || ['space'])[0])}") {\n${body(block.next)}\n}`;
      case 'event_whenmousescrolled':
        return `${pad}when whenMouseScrolled("${escapeString((block.fields.KEY_OPTION || ['up'])[0])}") {\n${body(block.next)}\n}`;
      case 'event_whenstopclicked':
        return `${pad}when whenStopClicked {\n${body(block.next)}\n}`;
      case 'event_whentouchingobject':
        return `${pad}when whenTouching(${this.renderExpression(block.inputs.TOUCHINGOBJECTMENU)}) {\n${body(block.next)}\n}`;
      default:
        return this.renderExtensionHat(block, pad, body);
    }
  }

  /** Render hats contributed by extensions, e.g. `when signals.onBang("x") {`. */
  renderExtensionHat(block: ProjectBlock, pad: string, body: (firstId: string | null | undefined) => string): any {
    const name = this.byOpcode.get(block.opcode);
    const entry = name ? this.catalog[name] : null;
    if (!entry || entry.kind !== 'hat') return null;
    const args = (entry.args || []).map((spec: any) => {
      if (spec.input) {
        return this.renderExpression((block.inputs || {})[spec.input]);
      }
      if (spec.field) {
        const field = (block.fields || {})[spec.field];
        return `"${escapeString(field ? field[0] : '')}"`;
      }
      return '0';
    });
    return `${pad}when ${name}(${args.join(', ')}) {\n${body(block.next)}\n}`;
  }

  renderFunction(defBlock: ProjectBlock): any {
    const protoId = firstOf(defBlock.inputs.custom_block);
    const proto = this.target.blocks[protoId];
    const mutation = (proto && proto.mutation) || {};
    const proccode = mutation.proccode || 'procedure';
    const ids: string[] = mutation.argumentids ? JSON.parse(mutation.argumentids as string) : [];
    const names: string[] = mutation.argumentnames ? JSON.parse(mutation.argumentnames as string) : [];
    // Parameter types live on the prototype's argument reporter shadows, not
    // in the mutation, so read them back or `loud: boolean` decompiles to a
    // string parameter.
    const params = names.map((name: string, index: number) => {
      const reporter = proto && this.target.blocks[firstOf(proto.inputs[ids[index]])];
      return reporter && reporter.opcode === 'argument_reporter_boolean' ? `${name}: boolean` : name;
    });
    const baseName = proccode.split(' ')[0];
    const returning = this.returningProccodes.has(proccode) ? 'returning ' : '';
    return `${returning}function ${baseName}(${params.join(', ')}) {\n${this.renderStack(defBlock.next, 1)}\n}`;
  }

  decompileTarget(target: ProjectTarget, indent = 0): string {
    const previous = this.target;
    this.target = target;
    const pad = '    '.repeat(indent);
    const sections = [];

    // Workspace comments that are not attached to a block sit at the top of
    // the target, matching where the compiler places standalone comments.
    for (const comment of Object.values(target.comments || {}) as any[]) {
      if (!comment || typeof comment.text !== 'string' || !comment.text.trim()) continue;
      if (comment.blockId != null && target.blocks?.[comment.blockId]) continue;
      sections.push(renderSourceComment(comment.text, pad));
    }

    // costumes / sounds
    const costumeEntries = (target.costumes || [])
      .map((c) => `        ${safeKey(c.name)}: "${this.assetPrefix}${c.md5ext}"`)
      .join(',\n');
    const soundEntries = (target.sounds || [])
      .map((s) => `        ${safeKey(s.name)}: "${this.assetPrefix}${s.md5ext}"`)
      .join(',\n');
    if (costumeEntries) sections.push(`${pad}costumes: {\n${costumeEntries}\n${pad}};`);
    if (soundEntries) sections.push(`${pad}sounds: {\n${soundEntries}\n${pad}};`);
    if (target.layerOrder != null && !target.isStage) sections.push(`${pad}layer: ${target.layerOrder};`);
    if (!target.isStage) {
      if (target.visible === false) sections.push(`${pad}visible: false;`);
      if (typeof target.x === 'number' && target.x !== 0) sections.push(`${pad}x: ${numberText(target.x)};`);
      if (typeof target.y === 'number' && target.y !== 0) sections.push(`${pad}y: ${numberText(target.y)};`);
      if (typeof target.size === 'number' && target.size !== 100)
        sections.push(`${pad}size: ${numberText(target.size)};`);
      if (typeof target.direction === 'number' && target.direction !== 90)
        sections.push(`${pad}direction: ${numberText(target.direction)};`);
      if (typeof target.rotationStyle === 'string' && target.rotationStyle && target.rotationStyle !== 'all around')
        sections.push(`${pad}rotationStyle: "${escapeString(target.rotationStyle)}";`);
      if (target.draggable === true) sections.push(`${pad}draggable: true;`);
    }
    const costumeIndex = Number.isInteger(target.currentCostume) ? target.currentCostume! : 0;
    const initialCostume = target.costumes?.[costumeIndex];
    if (costumeIndex !== 0 && initialCostume?.name != null)
      sections.push(`${pad}costume: "${escapeString(initialCostume.name)}";`);

    if (target.isStage) {
      for (const monitor of this.project.monitors || [])
        sections.push(`${pad}monitor: "${escapeString(JSON.stringify(monitor))}";`);
    }

    // variables + lists
    const names = this.variableNames.get(target);
    for (const [id, desc] of Object.entries(target.variables || {}) as Array<[string, any]>) {
      const cloud = desc[2] ? 'cloud ' : '';
      const name = names?.get(id) || sanitizeIdentifier(desc[0]);
      sections.push(`${pad}${cloud}let ${name} = ${literalText(desc[1])};`);
    }
    for (const [id, desc] of Object.entries(target.lists || {}) as Array<[string, any]>) {
      const items = (desc[1] || []).map((v: any) => literalText(v)).join(', ');
      const name = names?.get(id) || sanitizeIdentifier(desc[0]);
      sections.push(`${pad}list ${name} = [${items}];`);
    }

    // blocks
    const blockIds = Object.keys(target.blocks || {});
    const hats = blockIds.filter((id) => {
      const b = target.blocks[id];
      return b.topLevel && b.opcode !== 'procedures_definition' && b.opcode !== 'procedures_definition_return';
    });
    const defs = blockIds.filter((id) => {
      const opcode = target.blocks[id].opcode;
      return opcode === 'procedures_definition' || opcode === 'procedures_definition_return';
    });

    for (const id of defs) {
      const block = target.blocks[id];
      const comment = this.blockCommentText(block);
      const rendered = indentText(this.renderFunction(block), pad);
      sections.push(comment ? `${renderSourceComment(comment, pad)}\n${rendered}` : rendered);
    }
    for (const id of hats) {
      const block = target.blocks[id];
      const comment = this.blockCommentText(block);
      const rendered = this.renderHat(block, indent);
      if (rendered) {
        const text = indentText(rendered, pad);
        sections.push(comment ? `${renderSourceComment(comment, pad)}\n${text}` : text);
      } else {
        sections.push(`${pad}// unsupported block ${block.opcode}`);
      }
    }

    this.target = previous;
    return sections.join('\n\n');
  }

  decompile(): string {
    const out = [];
    const stage = this.project.targets.find((t) => t.isStage);
    const sprites = this.project.targets.filter((t) => !t.isStage);

    if (stage) {
      const body = this.decompileTarget(stage);
      if (body.trim()) out.push(body);
    }
    for (const sprite of sprites) {
      out.push(`sprite "${escapeString(sprite.name)}" {\n${this.decompileTarget(sprite, 1)}\n}`);
    }
    return `${out.join('\n\n')}\n`;
  }
}

function firstOf(input: any): any {
  if (!input) return null;
  if (Array.isArray(input)) return typeof input[1] === 'string' ? input[1] : null;
  return null;
}

/** Walk a statement stack (including substacks) looking for `return`. */
function stackHasReturn(target: ProjectTarget, firstId: string | null | undefined): boolean {
  let id = firstId;
  while (id) {
    const block = target.blocks[id];
    if (!block) break;
    if (block.opcode === 'procedures_return') return true;
    for (const [name, input] of Object.entries(block.inputs || {})) {
      if (!name.startsWith('SUBSTACK')) continue;
      const child = firstOf(input);
      if (child && stackHasReturn(target, child)) return true;
    }
    id = block.next;
  }
  return false;
}

function stripParen(text: string): string {
  return text;
}

function literalText(value: any): any {
  if (typeof value === 'number') return String(value);
  if (value === true || value === false) return String(value);
  return `"${escapeString(value)}"`;
}

function safeKey(name: string): string {
  return /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(name) ? name : `"${escapeString(name)}"`;
}

function indentText(text: string, prefix: string): string {
  if (!text) return '';
  return text
    .split('\n')
    .map((line) => `${prefix}${line}`)
    .join('\n');
}

/** Render editor comment text as valid Fx source comments. */
function renderSourceComment(text: string, pad: string): string {
  const raw = String(text ?? '');
  if (!raw.trim()) return '';
  const lines = raw.split(/\r?\n/);
  if (lines.length === 1) return `${pad}// ${lines[0]}`;
  return `${pad}/*\n${lines.map((line) => (line ? `${pad}${line}` : pad)).join('\n')}\n${pad}*/`;
}

/**
 * Decompile project JSON into Triflare Fx source.
 *
 * `options.catalog` adds extension entries (e.g. from vendored extensions).
 */
export function decompileProject(project: ProjectJson, options?: DecompileOptions): string {
  return new Decompiler(project, options).decompile();
}

/**
 * Decompile project JSON into Triflare Fx source. Archives go through
 * `decompileProjectFiles` in the archive module.
 */
export function decompile(input: ProjectJson, options?: DecompileOptions): string {
  return decompileProject(input, options);
}
