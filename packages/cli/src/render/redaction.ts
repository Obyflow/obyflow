import { configExists, loadConfig, resolveConfigPath, DEFAULT_REDACTION_CONFIG } from "@obyflow/core";
import type { RedactionConfig } from "@obyflow/core";

/**
 * The redaction rules from `obyflow.config.json` in `cwd`, or the defaults when
 * there is no config file. An existing but invalid config throws
 * `ConfigValidationError`: silently falling back to the defaults would drop the
 * custom fields and return them unredacted.
 */
export function loadRedactionConfig(cwd: string = process.cwd()): RedactionConfig {
  const path = resolveConfigPath(cwd);
  if (configExists(path)) {
    return loadConfig(path).redaction;
  }
  return DEFAULT_REDACTION_CONFIG;
}
