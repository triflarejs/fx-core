/**
 * Shared data model for the Fx core.
 *
 * Everything here is plain data: no Node built-ins, no classes that carry
 * runtime state, so values can cross worker and postMessage boundaries.
 */

/** A 1-based position in a source file. */
export interface SourceLocation {
  file?: string;
  line?: number;
  column?: number;
}

/** Details attached to an {@link FxError}. */
export interface ErrorInfo extends SourceLocation {
  source?: string;
}

export type TokenType = 'ident' | 'number' | 'string' | 'punct' | 'eof';

/** A single lexed token with its 1-based start position. */
export interface Token {
  type: TokenType;
  value: string;
  line: number;
  column: number;
  file: string;
}

/** A source comment, including its delimiters. */
export interface Comment {
  text: string;
  line: number;
  column: number;
  /** Index of the token that follows the comment. */
  after: number;
}

export interface TokenizeResult {
  tokens: Token[];
  comments: Comment[];
}

/**
 * A parsed AST node.
 *
 * The AST is intentionally loosely typed: nodes are discriminated by `type`
 * and each node's payload is documented by the parser. Consumers that need
 * per-node typing can narrow on `type`.
 */
export interface AstNode extends SourceLocation {
  type: string;
  [key: string]: unknown;
}

/** A parsed `Program` node (the root of a merged project). */
export interface Program extends AstNode {
  type: 'Program';
  stage: AstNode | null;
  sprites: AstNode[];
  topItems: AstNode[];
  tests?: AstNode[];
  standaloneComments?: AstNode[];
}

/* ----------------------------------------------------------------- catalog */

/** A catalog input descriptor (`{type: 'string'}`, menus, variables, ...). */
export interface CatalogInputSpec {
  type: string;
  menu?: string;
  field?: string;
  default?: unknown;
  [key: string]: unknown;
}

/** One catalog entry: a `category.block(...)` mapping onto a Scratch opcode. */
export interface CatalogEntry {
  kind?: string;
  opcode?: string;
  extension?: string;
  inputs?: Record<string, CatalogInputSpec>;
  fields?: Record<string, unknown>;
  args?: any[];
  extensionURL?: string;
  requiresExtension?: boolean;
  extendable?: boolean;
  stopBlock?: boolean;
  runOnly?: boolean;
  allowStatement?: boolean;
  dynamicNext?: boolean;
  [key: string]: unknown;
}

export type Catalog = Record<string, CatalogEntry>;

/* ---------------------------------------------------------- Scratch project */

/** A block as it appears in project JSON or scratch-vm's block map. */
export interface ProjectBlock {
  opcode: string;
  next?: string | null;
  parent?: string | null;
  inputs: Record<string, any>;
  fields: Record<string, any>;
  shadow?: boolean;
  topLevel?: boolean;
  mutation?: Record<string, unknown> & { proccode?: string };
  x?: number | null;
  y?: number | null;
  [key: string]: unknown;
}

export type BlockMap = Record<string, ProjectBlock>;

/** A workspace comment attached to a block or floating on its own. */
export interface WorkspaceComment {
  blockId?: string | null;
  text?: string;
  x?: number | null;
  y?: number | null;
  width?: number;
  height?: number;
  [key: string]: unknown;
}

export interface ProjectCostume {
  name: string;
  assetId: string;
  md5ext: string;
  dataFormat: string;
  rotationCenterX: number;
  rotationCenterY: number;
  bitmapResolution?: number;
  [key: string]: unknown;
}

export interface ProjectSound {
  name: string;
  assetId: string;
  md5ext: string;
  dataFormat: string;
  rate: number;
  sampleCount: number;
  [key: string]: unknown;
}

/** A compiled stage or sprite target. */
export interface ProjectTarget {
  isStage: boolean;
  name: string;
  blocks: BlockMap;
  comments: Record<string, WorkspaceComment>;
  variables: Record<string, unknown>;
  lists: Record<string, unknown>;
  broadcasts: Record<string, unknown>;
  costumes: ProjectCostume[];
  sounds: ProjectSound[];
  currentCostume?: number;
  volume?: number;
  layerOrder?: number;
  visible?: boolean;
  x?: number;
  y?: number;
  size?: number;
  direction?: number;
  draggable?: boolean;
  rotationStyle?: string;
  [key: string]: unknown;
}

/** The `project.json` payload. */
export interface ProjectJson {
  targets: ProjectTarget[];
  monitors: unknown[];
  extensions: string[];
  extensionURLs?: Record<string, string>;
  meta: { semver: string; vm: string; agent: string };
  [key: string]: unknown;
}

/** Project-level settings that come from `fx.yaml` or `fx.yml`. */
export interface ProjectConfig {
  name?: string;
  framerate?: number;
  width?: number;
  height?: number;
  turbo?: boolean;
  interpolation?: boolean;
  hq?: boolean;
  runtime?: Record<string, unknown>;
  extensions?: string[];
  unsandboxed?: string[];
}

/**
 * A parser AST node.
 *
 * Node payloads differ per `type` and are documented in the parser; this alias
 * keeps those shapes in one place while `type`/`loc` stay checkable.
 */
export type Node = { type: string; loc?: Token } & {
  [key: string]: any;
};

/** Body-brace token spans recorded by the parser for comment attachment. */
export interface NodeSpan {
  bodyOpen?: Token | null;
  bodyClose?: Token | null;
  elseOpen?: Token | null;
  elseClose?: Token | null;
}
