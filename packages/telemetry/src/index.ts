export {
  type ErrorReport,
  ErrorReporter,
  type ErrorReporterShape,
  frameFilename,
  makeSentryReporter,
  reportCause,
  scrubEvent,
  type SentryReporterOptions,
} from "./errors.ts";
export {
  enabledTelemetryLayer,
  sampledRoots,
  type TelemetryService,
  type TelemetryTransports,
  telemetryLayer,
} from "./telemetry-layer.ts";
export {
  scrubAttributes,
  scrubLogs,
  scrubText,
  scrubTraces,
  scrubbingSerialization,
} from "./scrub.ts";
export {
  parseDsn,
  type TelemetrySettings,
  TelemetrySettingsError,
  telemetrySettings,
} from "./settings.ts";
export {
  catchUnlessInterrupted,
  exitUnlessInterrupted,
  failureByName,
  logFailure,
  logFailureByName,
  survivePass,
} from "./forks.ts";
export { QuietWhenIdle, quietIdlePasses, quietWhenIdle } from "./quiet-passes.ts";
export { reportStrayCall, resetStrayCalls } from "./stray-calls.ts";
export { carrierOf, currentTraceCarrier, spanOfCarrier, TraceCarrier } from "./trace-carrier.ts";
export {
  currentOrigin,
  detachTrace,
  inOwnTrace,
  isTraceable,
  linkingRoots,
  linksTo,
  type OwnTraceOptions,
  traced,
  DetachedAt,
  TraceOrigin,
  Tracing,
  tracingOff,
  untraced,
} from "./trace-shape.ts";
