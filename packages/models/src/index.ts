// Public model, provider, and stream contract. Provider implementations and
// transport helpers remain private to this package.
export {
  addTokenUsage,
  calculateCost,
  getAllModels,
  getModel,
  getModels,
  getProviders,
  registerModel,
  resolveModel,
  totalTokenCount,
  unregisterProviderModels,
} from "./models";
export {
  getApiProvider,
  listApiProviders,
  parseModelRef,
  registerApiProvider,
  registerBuiltInApiProviders,
  unregisterApiProvider,
  stream,
  streamByRef,
  createModelStream,
} from "./registry";
export { OAuthSignInRequiredError, ProviderError } from "./providers/shared";
export { parseAuthMode } from "./auth";
export { OAuthLoginError } from "./oauth/errors";
export { refreshOAuthCredential, startOAuthLogin } from "./oauth/session";
export { listOAuthModels } from "./oauth/models";
// Used by the agent runtime to validate provider tool progress.
export {
  CACHE_RETENTIONS,
  GENERATION_OPTION_KEYS,
  isValidToolProgress,
  MODEL_SERVICE_TIERS,
  MODEL_VERBOSITIES,
  pickGenerationOptions,
  THINKING_LEVELS,
  THINKING_MODES,
  validateModelGenerationOptions,
} from "./protocol";

export type {
  ApiProvider,
  ModelStreamOptions,
} from "./registry";

export type {
  AssistantMessagePartial,
  AudioBlock,
  CacheRetention,
  ContentBlock,
  GenerationValidationOptions,
  ImageBlock,
  JsonObject,
  JsonPrimitive,
  JsonValue,
  KnownProtocol,
  KnownProvider,
  LlmContentBlock,
  LlmMessage,
  LlmModelUsage,
  LlmRequest,
  LlmResponse,
  LlmStopReason,
  LlmStreamEvent,
  LlmTokenUsage,
  LlmToolCall,
  LlmToolChoice,
  LlmToolDefinition,
  LlmToolResultBlock,
  LlmToolUseBlock,
  Model,
  ModelCatalog,
  ModelConfig,
  ModelCost,
  ModelCostRates,
  ModelCostTier,
  ModelGenerationOptions,
  ModelRef,
  ModelServiceTier,
  ModelVerbosity,
  Protocol,
  Provider,
  ProviderCallContext,
  ProviderConfig,
  ProviderModelConfig,
  ProviderStreamFn,
  ResourceBlock,
  ResourceLinkBlock,
  RunInteractionKind,
  RunInteractionRequest,
  ScopeRef,
  StreamBlock,
  StreamFn,
  TextBlock,
  ThinkingBlock,
  ThinkingLevel,
  ThinkingMode,
  ToolAnnotations,
  ToolCall,
  ToolCallBlock,
  ToolCallContent,
  ToolCallLocation,
  ToolCallOptions,
  ToolCallStatus,
  ToolCallUpdate,
  ToolKind,
  ToolProgress,
  ToolResult,
} from "./protocol";
export type {
  AuthMode,
  OAuthCredential,
  OAuthCredentialStore,
  OAuthFlow,
} from "./auth";
export type { OAuthLoginErrorCode } from "./oauth/errors";
export type {
  OAuthLoginOptions,
  OAuthLoginSession,
  OAuthRefreshOptions,
} from "./oauth/session";
export type {
  ListOAuthModelsOptions,
  OAuthModel,
} from "./oauth/models";
