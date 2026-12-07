// Problems of a pipeline configuration (ADR-0051) with stable codes and parameters, so clients translate them
// (the web's `configProblem.<code>` strings) while the API and the CLI keep the English `message`.

/** Every code the configuration validator can report. A test checks that the web has a string for each. */
export const CONFIG_PROBLEM_CODES = [
  "notObject",
  "unknownSection",
  "sectionNotObject",
  "rootBadName",
  "rootNoPath",
  "rootPathNotAbsolute",
  "rootUnknownSystem",
  "keyBadName",
  "keyBadType",
  "keyBadPad",
  "keyBadPattern",
  "keyBadChoices",
  "templateBadName",
  "templateNoPath",
  "templateUnknownRoot",
  "templateBadKind",
  "templateInvalid",
  "templateBadPath",
  "templateUndefinedKey",
  "templateUnknownType",
  "templateUnknownField",
  "templateBadFieldType",
  "softwareNotObject",
  "softwareBadKey",
  "softwareEntryNotObject",
  "softwareBadVersions",
  "softwareBadArgs",
  "softwareBadEnv",
  "softwareUnknownSystem",
  "softwarePathsNotAbsolute",
  "pluginsNotList",
  "pluginTwice",
  "pluginNoIntegration",
  "pluginUnknown",
  "publishNoType",
  "publishUnknownType",
  "publishMissingField",
  "publishBadField",
] as const;

export type ConfigProblemCode = (typeof CONFIG_PROBLEM_CODES)[number];

/** One problem: a stable code, the values its text names, and the English text the API and the CLI show. */
export interface ConfigProblem {
  code: ConfigProblemCode;
  params: Record<string, string>;
  message: string;
}

export function problem(code: ConfigProblemCode, params: Record<string, string>, message: string): ConfigProblem {
  return { code, params, message };
}
