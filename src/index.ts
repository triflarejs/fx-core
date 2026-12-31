/**
 * Triflare Fx core.
 *
 * Pure language, project, extension, archive and lint functions. Test and run
 * load the bundled VM runtime lazily. No function reads the host filesystem
 * or prints output.
 */
export { test, run, runExecutionChild, createNodeEndpointHost } from './api.js';
export { CATALOG } from './catalog.js';
export type { Catalog, CatalogEntry } from './types.js';
export { setProduct, loadProduct, DEFAULT_PRODUCT } from './product.js';
export type { Product } from './product.js';
export type { NodeEndpointHostOptions } from './runtime/node/endpoints.js';
export type {
  ExecutionOptions,
  NodeChildProcessOptions,
  SecurityOptions,
  PromptInput,
  TestSelection,
  TestSelectionInput,
} from './runtime/options.js';
export type { WebExecutionOptions } from './runtime/web/index.js';
export { normalizePromptInput } from './prompt.js';
export type { PromptHandler } from './prompt.js';
export { installHostBlocks } from './run/host-blocks.js';
export type { HostBlockOptions } from './run/host-blocks.js';
export { EndpointError, DEFAULT_ENDPOINT_LIMITS } from './run/endpoints/types.js';
export type {
  EndpointAdapterCallContext,
  EndpointAdapterCallbacks,
  EndpointAdapterSessionContext,
  EndpointEncoding,
  EndpointFileEntry,
  EndpointFileStat,
  EndpointHeaders,
  EndpointHostAdapter,
  EndpointGrants,
  EndpointLimits,
  EndpointPolicy,
  EndpointPolicyInput,
  EndpointResult,
  EndpointResultCode,
  EndpointResultError,
  EndpointState,
  RunEndReason,
  RunMode,
} from './run/endpoints/types.js';
export { normalizeEndpointPolicy } from './run/endpoints/grants.js';
export { listEndpointBlocks } from './run/endpoints/blocks.js';
export { LexError, FxError, ParseError, CompileError, FeatureError } from './errors.js';
export { tokenize, tokenizeWithComments } from './lexer.js';
export { parse, parseTokens } from './parser.js';
export { formatSource } from './formatter.js';
export { mergePrograms } from './project.js';
export { Compiler, compile } from './compiler.js';
export type {
  CompilerOptions,
  CompiledTargetResult,
  CompileTargetSpec,
  GlobalInterfaceEntry,
  AssetDependency,
  TargetBroadcast,
} from './compiler.js';
export {
  COMPILE_CACHE_FORMAT,
  COMPILER_ABI_VERSION,
  MemoryCompileCache,
  CacheAccess,
  createCompileCacheStats,
  stableSerialize,
  stableHash,
} from './compile-cache.js';
export type {
  CompileCacheStore,
  CompileCacheStats,
  CachedFileRecord,
  CachedAssetRecord,
  CachedTargetRecord,
  CachedTargetDependencies,
} from './compile-cache.js';
export type {
  CompileTimingEvent,
  CompileTimingListener,
  CompileTimingOption,
  CompileTimingTarget,
  CompileTimings,
} from './timing.js';
export {
  checkProject,
  compileProject,
  buildProject,
  parseConfigText,
  lintSource,
  fixSource,
  decompileProject,
  decompileProjectFiles,
  packProject,
  unpackProject,
} from './project-api.js';
export type { ProjectDiagnostic, ProjectOperationOptions, CompileProjectResult } from './project-api.js';
export { MemoryFs, createMemoryFs, listNames } from './fs.js';
export type { FileStat, ProjectFs } from './fs.js';
export { normalizeProjectPath, projectRelativePath, createProjectFileSet } from './project-files.js';
export type { ProjectFileInput, FileSet, ProjectFileSet } from './project-files.js';
export type { ProjectJson, Node } from './types.js';
export {
  DEFAULT_FX,
  DEFAULT_PROJECT,
  DEFAULT_RUN,
  DEFAULT_TESTS,
  DEFAULT_SECURITY,
  normalizeSecurity,
  loadConfigFrom,
  parseConfig,
} from './config.js';
export type { FxSettings, SecuritySettings, LibrarySetting } from './config.js';
export { validateConfigText, validateConfigObject, closestKey, formatConfigDiagnostic } from './config-diagnostics.js';
export type { ConfigDiagnostic } from './config-diagnostics.js';
export {
  CONFIG_KEYS,
  CONFIG_TOP_LEVEL_KEYS,
  CONFIG_TOP_LEVEL_ALIASES,
  CONFIG_PROJECT_KEYS,
  CONFIG_PROJECT_ALIASES,
  CONFIG_FX_KEYS,
  CONFIG_VENDOR_KEYS,
  CONFIG_LINT_KEYS,
  CONFIG_LINT_LEVELS,
  CONFIG_LINT_LEVEL_ALIASES,
  CONFIG_SECURITY_KEYS,
  CONFIG_SECURITY_MODES,
  CONFIG_TEST_KEYS,
  CONFIG_RUN_KEYS,
} from './config-schema.js';
export {
  RULES as LINT_RULES,
  PRESETS as LINT_PRESETS,
  PRESET_NAMES as LINT_PRESET_NAMES,
  CATEGORIES as LINT_CATEGORIES,
  SEVERITIES as LINT_SEVERITIES,
  META_RULE_IDS as LINT_META_RULE_IDS,
} from './lint/rules.js';
export type { Rule as LintRule } from './lint/rules.js';
export {
  LIBRARY_ROOT,
  normalizeLibrariesOption,
  mountLibraries,
  resolveSourceEntries,
  sourceDisplayPath,
} from './source-resolution.js';
export type { LibrariesOption, ParseCache, ResolvedSource } from './source-resolution.js';
export {
  createSourceMap,
  recordBlockLocation,
  normalizeSourceMap,
  locateBlock,
  runtimeBlockIds,
  locateRuntimeError,
  formatSourceLocation,
} from './source-map.js';
export type { SourceMap, SourceMapBlock, LocatedBlock } from './source-map.js';
export { analyzeProject } from './symbols.js';
export type {
  SymbolKind,
  SymbolScope,
  SymbolLocation,
  SymbolReference,
  SymbolDefinition,
  ProjectInclude,
  ProjectAnalysis,
  AnalyzeProjectOptions,
} from './symbols.js';
export { createProjectSession } from './session.js';
export type {
  ProjectSession,
  ProjectSessionUpdate,
  ProjectSessionStats,
  BuildProjectResult,
  CheckProjectResult,
} from './session.js';
export { createBuildManifest, verifyBuild } from './manifest.js';
export type {
  BuildManifest,
  BuildManifestFile,
  BuildManifestProject,
  CreateBuildManifestOptions,
  BuildVerificationMismatch,
  BuildVerificationResult,
} from './manifest.js';
export { diffProjects, mergeProjects } from './project-diff.js';
export type {
  ProjectLike,
  DiffProjectOptions,
  BlockDiff,
  EntryDiff,
  TargetDiff,
  ProjectDiff,
  MergeConflict,
  MergeProjectsOptions,
  MergeProjectsResult,
} from './project-diff.js';
export { auditExtensionCapabilities, auditExtensionSource, CAPABILITY_NAMES } from './extension-capabilities.js';
export type {
  ExtensionCapabilities,
  BlockKindCounts,
  ExtensionSourceAudit,
  ExtensionCapabilityReport,
  ExtensionRisk,
  ExtensionCapabilityAudit,
  CapabilityAuditInput,
} from './extension-capabilities.js';
export { BUILTIN_EXTENSION_IDS, BUILTIN_EXTENSIONS, isBuiltinExtension } from './builtin-extensions.js';
export { rewriteExtensionUrl, isExtensionUrl, EXTENSION_URL_SCHEMES } from './extension-urls.js';
export {
  LOCK_FILENAME,
  LOCK_VERSION,
  ExtensionLockError,
  readLock,
  verifyLockHash,
  lockEntryFor,
  lockEntryForExtension,
} from './extension-lock.js';
export { loadProjectCatalog } from './project-catalog.js';
export { resolveProjectExtensions } from './extension-resolution.js';
export {
  OPTIONAL_FEATURES,
  CORE_FEATURES,
  DEFAULT_VENDOR_DIR,
  optionalFeatureNames,
  coreFeatureNames,
  findOptionalFeature,
  getOptionalFeature,
  optionalFeatureForExtension,
  isOptionalFeatureOn,
  defaultOptionalFeatureFile,
  resolveOptionalFeatureFile,
  optionalFeatureSetting,
  optionalFeatureEnabled,
  optionalFeatureSource,
} from './feature-registry.js';
export type { OptionalFeature, OptionalFeatureKind } from './feature-registry.js';
export {
  enableOptionalFeature,
  disableOptionalFeature,
  updateOptionalFeature,
  migrateOptionalFeatureConfig,
} from './features.js';
export type {
  FeatureConfigLocation,
  EnableOptionalFeatureOptions,
  EnableOptionalFeatureResult,
  DisableOptionalFeatureOptions,
  DisableOptionalFeatureResult,
  UpdateOptionalFeatureOptions,
  UpdateOptionalFeatureResult,
  MigrateOptionalFeatureConfigOptions,
  MigrateOptionalFeatureConfigResult,
} from './features.js';
export {
  inspectExtension,
  clearInspectionCache,
  extensionDataUri,
  readExtensionDataUri,
  evaluateExtensionAny,
  detectExtensionCapabilities,
} from './extensions.js';
export type {
  ExtensionInfo,
  ExtensionEvaluator,
  InspectExtensionOptions,
  InspectExtensionResult,
  ExtensionCapabilityFlags,
  DetectedExtensionCapabilities,
} from './extensions.js';
export { createIframeEvaluator } from './browser-sandbox.js';
export { MAX_UNCOMPRESSED_SIZE, MAX_ARCHIVE_UNCOMPRESSED_SIZE } from './archive.js';
export { decompile } from './decompiler.js';
export type { DecompileOptions } from './decompiler.js';
export { encodeBase64, decodeBase64, encodeBase64Bytes, decodeBase64Bytes } from './base64.js';
export { sha256, sha256Bytes } from './sha256.js';
