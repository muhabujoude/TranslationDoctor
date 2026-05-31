import * as vscode from 'vscode';

type Settings = {
  languages: string[];
  translationRootDir: string;
  translationFilePattern: string;
  sourceIncludeGlob: string;
  sourceExcludeGlob: string;
  translationFunctions: string[];
  minLiteralLength: number;
};

type SourcePosition = {
  uri: vscode.Uri;
  line: number;
  column: number;
  range: vscode.Range;
};

type KeyUsage = SourcePosition & {
  key: string;
};

type UntranslatedLiteral = SourcePosition & {
  text: string;
};

type AnalysisResult = {
  untranslated: UntranslatedLiteral[];
  keyUsages: Map<string, KeyUsage[]>;
  partialKeyUsages: KeyUsage[];
  keysByLanguage: Map<string, Set<string>>;
  emptyKeysByLanguage: Map<string, Set<string>>;
  loadedFilesByLanguage: Map<string, number>;
  detectionNotesByLanguage: Map<string, string[]>;
  missingByLanguage: Map<string, string[]>;
  emptyByLanguage: Map<string, string[]>;
  missingUsages: KeyUsage[];
  emptyUsages: KeyUsage[];
  missingTranslationFiles: string[];
};

type TranslationParseResult = {
  keys: Set<string>;
  emptyKeys: Set<string>;
};

const CONFIG_SECTION = 'translationDoctor';
const PROJECT_CONFIG_FILE = '.translation-doctor.json';
const REPORT_FILE = 'translation-report.md';
const DEFAULTS: Settings = {
  languages: ['en'],
  translationRootDir: 'i18n',
  translationFilePattern: 'src/locales/{lang}.json',
  sourceIncludeGlob: '**/*.{ts,tsx,js,jsx,vue,svelte}',
  sourceExcludeGlob: '**/{node_modules,dist,build,.git,out,coverage}/**',
  translationFunctions: ['t', 'i18n.t', 'translate'],
  minLiteralLength: 3,
};

export function activate(context: vscode.ExtensionContext): void {
  const output = vscode.window.createOutputChannel('Translation Doctor');
  const diagnostics = vscode.languages.createDiagnosticCollection('translation-doctor');

  void bootstrapProjectConfig();

  const scanCommand = vscode.commands.registerCommand('translationDoctor.scan', async () => {
    diagnostics.clear();

    if (!vscode.workspace.workspaceFolders || vscode.workspace.workspaceFolders.length === 0) {
      vscode.window.showErrorMessage('Open a workspace folder first.');
      return;
    }

    const settings = await getSettings();
    if (settings.languages.length === 0) {
      vscode.window.showErrorMessage('No languages configured. Run "Translation Doctor: Configure" first.');
      return;
    }

    const result = await analyzeWorkspace(settings);
    publishDiagnostics(result, diagnostics);
    renderReport(result, settings, output);
    const reportResult = await writeMarkdownReport(result, settings);
    if (reportResult.error) {
      output.appendLine(`Failed to write markdown report: ${reportResult.error}`);
      output.show(true);
      vscode.window.showErrorMessage(`Translation Doctor could not create ${REPORT_FILE}: ${reportResult.error}`);
    } else if (reportResult.uri) {
      output.appendLine(`Markdown report written: ${vscode.workspace.asRelativePath(reportResult.uri)}`);
    }

    const missingTotal = [...result.missingByLanguage.values()].reduce((sum, keys) => sum + keys.length, 0);
    const emptyTotal = [...result.emptyByLanguage.values()].reduce((sum, keys) => sum + keys.length, 0);
    vscode.window.showInformationMessage(
      `Translation Doctor complete: ${result.untranslated.length} untranslated literal(s), ${missingTotal} missing key(s), ${emptyTotal} empty value key(s). Report: ${
        reportResult.uri ? vscode.workspace.asRelativePath(reportResult.uri) : REPORT_FILE
      }`
    );
  });


  const configureCommand = vscode.commands.registerCommand('translationDoctor.configure', async () => {
    const current = await getSettings();

    const currentLanguages = current.languages.join(', ');
    const languagesInput = await vscode.window.showInputBox({
      prompt: 'Languages (comma-separated), e.g. en, ar',
      value: currentLanguages,
      ignoreFocusOut: true,
    });
    if (languagesInput === undefined) {
      return;
    }

    const currentRootDir = current.translationRootDir;
    const rootDirInput = await vscode.window.showInputBox({
      prompt: 'Translation root folder (leave empty to use translationFilePattern), e.g. i18n',
      value: currentRootDir,
      ignoreFocusOut: true,
    });
    if (rootDirInput === undefined) {
      return;
    }

    const currentPattern = current.translationFilePattern;
    const patternInput = await vscode.window.showInputBox({
      prompt: 'Translation file pattern (use {lang}), e.g. src/locales/{lang}.json',
      value: currentPattern,
      ignoreFocusOut: true,
    });
    if (patternInput === undefined) {
      return;
    }

    const currentInclude = current.sourceIncludeGlob;
    const includeInput = await vscode.window.showInputBox({
      prompt: 'Source include glob',
      value: currentInclude,
      ignoreFocusOut: true,
    });
    if (includeInput === undefined) {
      return;
    }

    const currentExclude = current.sourceExcludeGlob;
    const excludeInput = await vscode.window.showInputBox({
      prompt: 'Source exclude glob',
      value: currentExclude,
      ignoreFocusOut: true,
    });
    if (excludeInput === undefined) {
      return;
    }

    const currentFunctions = current.translationFunctions.join(', ');
    const functionsInput = await vscode.window.showInputBox({
      prompt: 'Translation function names (comma-separated), e.g. t, i18n.t',
      value: currentFunctions,
      ignoreFocusOut: true,
    });
    if (functionsInput === undefined) {
      return;
    }

    const minLiteralInput = await vscode.window.showInputBox({
      prompt: 'Minimum literal length (number >= 1)',
      value: String(current.minLiteralLength),
      ignoreFocusOut: true,
      validateInput: (value) => {
        const numeric = Number(value);
        return Number.isFinite(numeric) && numeric >= 1
          ? undefined
          : 'Enter a valid number greater than or equal to 1.';
      },
    });
    if (minLiteralInput === undefined) {
      return;
    }

    const languages = splitCsv(languagesInput);
    const functions = splitCsv(functionsInput);
    const minLiteralLength = Math.max(1, Math.floor(Number(minLiteralInput)));

    const nextSettings: Settings = {
      languages,
      translationRootDir: rootDirInput.trim(),
      translationFilePattern: patternInput.trim(),
      sourceIncludeGlob: includeInput.trim(),
      sourceExcludeGlob: excludeInput.trim(),
      translationFunctions: functions,
      minLiteralLength,
    };

    const configUri = await writeProjectConfigFile(nextSettings);
    if (!configUri) {
      vscode.window.showErrorMessage('Open a workspace folder first.');
      return;
    }

    vscode.window.showInformationMessage(
      `Translation Doctor configuration saved to ${vscode.workspace.asRelativePath(configUri)}.`
    );
  });

  const openReportCommand = vscode.commands.registerCommand('translationDoctor.openReport', async () => {
    const root = vscode.workspace.workspaceFolders?.[0]?.uri;
    if (!root) {
      vscode.window.showErrorMessage('Open a workspace folder first.');
      return;
    }

    const reportUri = vscode.Uri.joinPath(root, REPORT_FILE);
    if (!(await fileExists(reportUri))) {
      vscode.window.showWarningMessage(`Report file not found. Run "Translation Doctor: Scan Workspace" first.`);
      return;
    }

    const doc = await vscode.workspace.openTextDocument(reportUri);
    await vscode.window.showTextDocument(doc, { preview: false });
  });

  context.subscriptions.push(scanCommand, configureCommand, openReportCommand, output, diagnostics);
}

export function deactivate(): void {
  // no-op
}

async function getSettings(): Promise<Settings> {
  const base = getWorkspaceSettings();
  const ensured = await ensureProjectConfigFile(base);
  if (!ensured.uri) {
    return base;
  }

  const fromFile = await readProjectConfigFile(ensured.uri);
  if (!fromFile) {
    return base;
  }

  return {
    languages: fromFile.languages ?? base.languages,
    translationRootDir: fromFile.translationRootDir ?? base.translationRootDir,
    translationFilePattern: fromFile.translationFilePattern ?? base.translationFilePattern,
    sourceIncludeGlob: fromFile.sourceIncludeGlob ?? base.sourceIncludeGlob,
    sourceExcludeGlob: fromFile.sourceExcludeGlob ?? base.sourceExcludeGlob,
    translationFunctions: fromFile.translationFunctions ?? base.translationFunctions,
    minLiteralLength: fromFile.minLiteralLength ?? base.minLiteralLength,
  };
}

function getWorkspaceSettings(): Settings {
  const config = vscode.workspace.getConfiguration(CONFIG_SECTION);

  return {
    languages: (config.get<string[]>('languages') ?? DEFAULTS.languages).map((lang) => lang.trim()).filter(Boolean),
    translationRootDir: (config.get<string>('translationRootDir') ?? DEFAULTS.translationRootDir).trim(),
    translationFilePattern: config.get<string>('translationFilePattern') ?? DEFAULTS.translationFilePattern,
    sourceIncludeGlob: config.get<string>('sourceIncludeGlob') ?? DEFAULTS.sourceIncludeGlob,
    sourceExcludeGlob: config.get<string>('sourceExcludeGlob') ?? DEFAULTS.sourceExcludeGlob,
    translationFunctions: (config.get<string[]>('translationFunctions') ?? DEFAULTS.translationFunctions)
      .map((name) => name.trim())
      .filter(Boolean),
    minLiteralLength: config.get<number>('minLiteralLength') ?? DEFAULTS.minLiteralLength,
  };
}

async function bootstrapProjectConfig(): Promise<void> {
  const ensured = await ensureProjectConfigFile(getWorkspaceSettings());
  if (ensured.created && ensured.uri) {
    vscode.window.showInformationMessage(
      `Translation Doctor created ${vscode.workspace.asRelativePath(ensured.uri)} with default settings.`
    );
  }
}

function getProjectConfigUri(): vscode.Uri | undefined {
  const folder = vscode.workspace.workspaceFolders?.[0];
  if (!folder) {
    return undefined;
  }

  return vscode.Uri.joinPath(folder.uri, PROJECT_CONFIG_FILE);
}

async function ensureProjectConfigFile(defaultSettings: Settings): Promise<{ uri?: vscode.Uri; created: boolean }> {
  const uri = getProjectConfigUri();
  if (!uri) {
    return { created: false };
  }

  if (await fileExists(uri)) {
    return { uri, created: false };
  }

  await writeProjectConfigFile(defaultSettings);
  return { uri, created: true };
}

async function fileExists(uri: vscode.Uri): Promise<boolean> {
  try {
    await vscode.workspace.fs.stat(uri);
    return true;
  } catch {
    return false;
  }
}

async function writeProjectConfigFile(settings: Settings): Promise<vscode.Uri | undefined> {
  const uri = getProjectConfigUri();
  if (!uri) {
    return undefined;
  }

  const raw = JSON.stringify(settings, null, 2);
  await vscode.workspace.fs.writeFile(uri, new TextEncoder().encode(`${raw}\n`));
  return uri;
}

async function readProjectConfigFile(uri: vscode.Uri): Promise<Partial<Settings> | undefined> {
  try {
    const raw = await readText(uri);
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    return sanitizeProjectConfig(parsed);
  } catch {
    vscode.window.showWarningMessage(
      `Could not parse ${vscode.workspace.asRelativePath(uri)}. Falling back to workspace settings.`
    );
    return undefined;
  }
}

function sanitizeProjectConfig(parsed: Record<string, unknown>): Partial<Settings> {
  const output: Partial<Settings> = {};

  if (Array.isArray(parsed.languages)) {
    output.languages = parsed.languages
      .filter((value): value is string => typeof value === 'string')
      .map((value) => value.trim())
      .filter(Boolean);
  }

  if (typeof parsed.translationFilePattern === 'string') {
    output.translationFilePattern = parsed.translationFilePattern.trim();
  }

  if (typeof parsed.translationRootDir === 'string') {
    output.translationRootDir = parsed.translationRootDir.trim();
  }

  if (typeof parsed.sourceIncludeGlob === 'string') {
    output.sourceIncludeGlob = parsed.sourceIncludeGlob.trim();
  }

  if (typeof parsed.sourceExcludeGlob === 'string') {
    output.sourceExcludeGlob = parsed.sourceExcludeGlob.trim();
  }

  if (Array.isArray(parsed.translationFunctions)) {
    output.translationFunctions = parsed.translationFunctions
      .filter((value): value is string => typeof value === 'string')
      .map((value) => value.trim())
      .filter(Boolean);
  }

  if (typeof parsed.minLiteralLength === 'number' && Number.isFinite(parsed.minLiteralLength)) {
    output.minLiteralLength = Math.max(1, Math.floor(parsed.minLiteralLength));
  }

  return output;
}

async function analyzeWorkspace(settings: Settings): Promise<AnalysisResult> {
  const sourceFiles = await vscode.workspace.findFiles(settings.sourceIncludeGlob, settings.sourceExcludeGlob);

  const keyUsages = new Map<string, KeyUsage[]>();
  const partialKeyUsages: KeyUsage[] = [];
  const untranslated: UntranslatedLiteral[] = [];

  for (const uri of sourceFiles) {
    const text = await readText(uri);
    const parsed = parseSourceFile(uri, text, settings.translationFunctions, settings.minLiteralLength);

    untranslated.push(...parsed.untranslated);

    for (const usage of parsed.keyUsages) {
      if (isPartialTranslationKey(usage.key)) {
        partialKeyUsages.push(usage);
        continue;
      }

      const list = keyUsages.get(usage.key) ?? [];
      list.push(usage);
      keyUsages.set(usage.key, list);
    }
  }

  const keysByLanguage = new Map<string, Set<string>>();
  const emptyKeysByLanguage = new Map<string, Set<string>>();
  const loadedFilesByLanguage = new Map<string, number>();
  const detectionNotesByLanguage = new Map<string, string[]>();
  const missingTranslationFiles: string[] = [];

  for (const lang of settings.languages) {
    const loaded = await loadLanguageKeys(lang, settings);
    if (!loaded.found) {
      const expectedPatternRaw = effectiveTranslationPattern(settings);
      const expectedPattern = expectedPatternRaw.includes('{lang}')
        ? expectedPatternRaw.split('{lang}').join(lang)
        : expectedPatternRaw;
      missingTranslationFiles.push(
        `${lang}: no translation sources found (pattern: ${expectedPattern}, fallback: **/i18n/index.{ts,js,mjs,cjs})`
      );
    }

    keysByLanguage.set(lang, loaded.keys);
    emptyKeysByLanguage.set(lang, loaded.emptyKeys);
    loadedFilesByLanguage.set(lang, loaded.fileCount);
    detectionNotesByLanguage.set(lang, loaded.detectionNotes);
  }

  const usedKeys = [...keyUsages.keys()].sort((a, b) => a.localeCompare(b));
  const missingByLanguage = new Map<string, string[]>();

  for (const lang of settings.languages) {
    const existing = keysByLanguage.get(lang) ?? new Set<string>();
    const missing = usedKeys.filter((key) => !existing.has(key));
    missingByLanguage.set(lang, missing);
  }

  const missingInAnyLanguage = new Set<string>();
  const emptyInAnyLanguage = new Set<string>();
  for (const keys of missingByLanguage.values()) {
    for (const key of keys) {
      missingInAnyLanguage.add(key);
    }
  }

  const emptyByLanguage = new Map<string, string[]>();
  for (const lang of settings.languages) {
    const emptySet = emptyKeysByLanguage.get(lang) ?? new Set<string>();
    const emptyUsed = usedKeys.filter((key) => emptySet.has(key));
    emptyByLanguage.set(lang, emptyUsed);
    for (const key of emptyUsed) {
      emptyInAnyLanguage.add(key);
    }
  }

  const missingUsages: KeyUsage[] = [];
  for (const key of missingInAnyLanguage) {
    const usages = keyUsages.get(key);
    if (!usages) {
      continue;
    }
    missingUsages.push(...usages);
  }

  const emptyUsages: KeyUsage[] = [];
  for (const key of emptyInAnyLanguage) {
    const usages = keyUsages.get(key);
    if (!usages) {
      continue;
    }
    emptyUsages.push(...usages);
  }

  return {
    untranslated,
    keyUsages,
    partialKeyUsages,
    keysByLanguage,
    emptyKeysByLanguage,
    loadedFilesByLanguage,
    detectionNotesByLanguage,
    missingByLanguage,
    emptyByLanguage,
    missingUsages,
    emptyUsages,
    missingTranslationFiles,
  };
}

async function loadLanguageKeys(
  lang: string,
  settings: Settings
): Promise<{ keys: Set<string>; emptyKeys: Set<string>; found: boolean; fileCount: number; detectionNotes: string[] }> {
  const keys = new Set<string>();
  const emptyKeys = new Set<string>();
  const loadedFiles = new Set<string>();
  const detectionNotes: string[] = [];
  const effectivePattern = effectiveTranslationPattern(settings);
  const pattern = effectivePattern.includes('{lang}')
    ? effectivePattern.split('{lang}').join(lang)
    : effectivePattern;

  const patternFiles = await vscode.workspace.findFiles(pattern, settings.sourceExcludeGlob, 500);
  const candidateUris = new Map<string, vscode.Uri>();
  for (const uri of patternFiles) {
    candidateUris.set(uri.toString(), uri);
  }

  if (patternFiles.length > 0) {
    detectionNotes.push(`explicit pattern matched: ${patternFiles.length} file(s) using ${pattern}`);
  } else {
    const autoDetected = await autoDetectTranslationFiles(lang, settings);
    for (const uri of autoDetected.files) {
      candidateUris.set(uri.toString(), uri);
    }
    detectionNotes.push(...autoDetected.notes);
  }

  const filesFromIndex = new Set<string>();

  for (const uri of candidateUris.values()) {
    const added = await collectKeysFromTranslationUri(uri, lang, keys, emptyKeys, loadedFiles);
    if (!added && isScriptFile(uri)) {
      const langFiles = await resolveLangFilesFromIndexFile(uri, lang);
      for (const file of langFiles) {
        filesFromIndex.add(file.toString());
      }
    }
  }

  for (const uriString of filesFromIndex) {
    await collectKeysFromTranslationUri(vscode.Uri.parse(uriString), lang, keys, emptyKeys, loadedFiles);
  }

  // Fallback for projects that keep a single i18n index file importing ./ar and ./en trees.
  if (keys.size === 0) {
    const i18nIndexCandidates = await vscode.workspace.findFiles('**/i18n/index.{ts,js,mjs,cjs}', settings.sourceExcludeGlob);
    for (const indexFile of i18nIndexCandidates) {
      const langFiles = await resolveLangFilesFromIndexFile(indexFile, lang);
      for (const file of langFiles) {
        await collectKeysFromTranslationUri(file, lang, keys, emptyKeys, loadedFiles);
      }
    }
    if (i18nIndexCandidates.length > 0) {
      detectionNotes.push(`fallback index scan: ${i18nIndexCandidates.length} i18n index file(s)`);
    }
  }

  if (detectionNotes.length === 0) {
    detectionNotes.push('no detection hints found');
  }

  return { keys, emptyKeys, found: keys.size > 0, fileCount: loadedFiles.size, detectionNotes };
}

async function autoDetectTranslationFiles(
  lang: string,
  settings: Settings
): Promise<{ files: vscode.Uri[]; notes: string[] }> {
  const files = new Map<string, vscode.Uri>();
  const notes: string[] = [];

  const conventionalGlobs = [
    `**/i18n/${lang}/**/*.json`,
    `**/locales/${lang}/**/*.json`,
    `**/translations/${lang}/**/*.json`,
  ];

  for (const glob of conventionalGlobs) {
    const matches = await vscode.workspace.findFiles(glob, settings.sourceExcludeGlob, 300);
    for (const match of matches) {
      files.set(match.toString(), match);
    }
    if (matches.length > 0) {
      notes.push(`auto convention matched ${matches.length} file(s): ${glob}`);
    }
  }

  const i18nEntrypoints = new Map<string, vscode.Uri>();
  const entrypointGlobs = ['**/*i18n*.{ts,tsx,js,jsx,mjs,cjs}', '**/*translation*.{ts,tsx,js,jsx,mjs,cjs}'];
  for (const glob of entrypointGlobs) {
    const matches = await vscode.workspace.findFiles(glob, settings.sourceExcludeGlob, 200);
    for (const match of matches) {
      i18nEntrypoints.set(match.toString(), match);
    }
  }

  for (const entry of i18nEntrypoints.values()) {
    const text = await readText(entry);
    if (!looksLikeI18nBootstrap(text, settings.translationFunctions)) {
      continue;
    }

    const resolved = await resolveLangFilesFromIndexFile(entry, lang);
    for (const uri of resolved) {
      files.set(uri.toString(), uri);
    }

    if (resolved.length > 0) {
      notes.push(`auto traced i18n bootstrap: ${vscode.workspace.asRelativePath(entry)} -> ${resolved.length} file(s)`);
    }
  }

  return { files: [...files.values()], notes };
}

function looksLikeI18nBootstrap(text: string, translationFunctions: string[]): boolean {
  const hasI18nHints = /i18n|i18next|initReactI18next|resources|supportedLngs/i.test(text);
  const usesTranslateCall = translationFunctions.some((name) => {
    const escaped = escapeRegex(name);
    const regex = new RegExp(`${escaped}\\s*\\(`, 'i');
    return regex.test(text);
  });

  return hasI18nHints || usesTranslateCall;
}

function effectiveTranslationPattern(settings: Settings): string {
  const root = settings.translationRootDir.trim();
  if (!root) {
    return settings.translationFilePattern;
  }

  const normalized = root
    .replace(/\\/g, '/')
    .split('/')
    .map((part) => part.trim())
    .filter(Boolean)
    .join('/');
  if (!normalized) {
    return settings.translationFilePattern;
  }

  return `${normalized}/{lang}/**/*.json`;
}

async function collectKeysFromTranslationUri(
  uri: vscode.Uri,
  lang: string,
  keys: Set<string>,
  emptyKeys: Set<string>,
  loadedFiles: Set<string>
): Promise<boolean> {
  const ext = lowerExt(uri);

  if (ext === '.json' || isScriptFile(uri)) {
    loadedFiles.add(uri.toString());
    const raw = await readText(uri);
    const parsed = withFileNamespaceVariants(parseTranslationKeysByExtension(raw, ext), uri);
    for (const key of parsed.keys) {
      keys.add(key);
    }
    for (const key of parsed.emptyKeys) {
      emptyKeys.add(key);
    }

    if (parsed.keys.size > 0) {
      return true;
    }

    // If script file does not contain direct translation object, treat it as index and resolve language-linked imports.
    if (isScriptFile(uri)) {
      const langFiles = await resolveLangFilesFromIndexFile(uri, lang);
      let added = false;

      for (const langFile of langFiles) {
        loadedFiles.add(langFile.toString());
        const langRaw = await readText(langFile);
        const langExt = lowerExt(langFile);
        const parsedLang = withFileNamespaceVariants(parseTranslationKeysByExtension(langRaw, langExt), langFile);
        for (const key of parsedLang.keys) {
          keys.add(key);
        }
        for (const key of parsedLang.emptyKeys) {
          emptyKeys.add(key);
        }
        if (parsedLang.keys.size > 0) {
          added = true;
        }
      }

      return added;
    }
  }

  return false;
}

function withFileNamespaceVariants(parsed: TranslationParseResult, uri: vscode.Uri): TranslationParseResult {
  const namespace = fileBasenameWithoutExt(uri);
  if (!namespace || namespace.toLowerCase() === 'index') {
    return parsed;
  }

  const keys = new Set<string>(parsed.keys);
  const emptyKeys = new Set<string>(parsed.emptyKeys);

  for (const key of parsed.keys) {
    keys.add(`${namespace}.${key}`);
    keys.add(`${namespace}:${key}`);
  }

  for (const key of parsed.emptyKeys) {
    emptyKeys.add(`${namespace}.${key}`);
    emptyKeys.add(`${namespace}:${key}`);
  }

  return { keys, emptyKeys };
}

function fileBasenameWithoutExt(uri: vscode.Uri): string {
  const parts = uri.path.split('/');
  const name = parts[parts.length - 1] ?? '';
  const dot = name.lastIndexOf('.');
  return dot < 0 ? name : name.slice(0, dot);
}

async function resolveLangFilesFromIndexFile(indexFile: vscode.Uri, lang: string): Promise<vscode.Uri[]> {
  const text = await readText(indexFile);
  const baseDir = directoryUri(indexFile);
  const results = new Set<string>();
  const importRegex = /(?:import|export)\s+[\s\S]*?\sfrom\s+['"]([^'"]+)['"]/g;

  for (const match of text.matchAll(importRegex)) {
    const specifier = (match[1] ?? '').trim();
    if (!specifier || !specifier.startsWith('.')) {
      continue;
    }

    if (!isLangSpecifier(specifier, lang)) {
      continue;
    }

    const resolved = await resolveImportSpecifier(baseDir, specifier);
    for (const uri of resolved) {
      if (isSupportedTranslationFile(uri)) {
        results.add(uri.toString());
      }
    }
  }

  const importDerivedDirs = discoverLangDirectorySpecifiers(text, lang);
  for (const dirSpecifier of importDerivedDirs) {
    const resolvedDirs = await resolveImportSpecifierDirectories(baseDir, dirSpecifier);
    for (const dir of resolvedDirs) {
      const langFiles = await collectTranslationFilesRecursively(dir);
      for (const uri of langFiles) {
        results.add(uri.toString());
      }
    }
  }

  const langDir = vscode.Uri.joinPath(baseDir, lang);
  if (await isDirectory(langDir)) {
    const langFiles = await collectTranslationFilesRecursively(langDir);
    for (const uri of langFiles) {
      results.add(uri.toString());
    }
  }

  return [...results].map((value) => vscode.Uri.parse(value));
}

function directoryUri(fileUri: vscode.Uri): vscode.Uri {
  const normalized = fileUri.path.replace(/\\/g, '/');
  const idx = normalized.lastIndexOf('/');
  const dirPath = idx > 0 ? normalized.slice(0, idx) : normalized;
  return fileUri.with({ path: dirPath });
}

function discoverLangDirectorySpecifiers(text: string, lang: string): string[] {
  const found = new Set<string>();
  const importRegex = /(?:import|export)\s+[\s\S]*?\sfrom\s+['"]([^'"]+)['"]/g;

  for (const match of text.matchAll(importRegex)) {
    const specifier = (match[1] ?? '').trim().replace(/\\/g, '/');
    if (!specifier.startsWith('.')) {
      continue;
    }

    const parts = specifier.split('/').filter(Boolean);
    const langIndex = parts.findIndex((part) => part === lang);
    if (langIndex < 0) {
      continue;
    }

    const dirParts = parts.slice(0, langIndex + 1);
    if (dirParts.length > 0) {
      found.add(dirParts.join('/'));
    }
  }

  return [...found];
}

async function resolveImportSpecifierDirectories(baseDir: vscode.Uri, specifier: string): Promise<vscode.Uri[]> {
  const normalized = specifier.replace(/\\/g, '/');
  const uri = vscode.Uri.joinPath(baseDir, ...normalized.split('/').filter(Boolean));

  if (await isDirectory(uri)) {
    return [uri];
  }

  return [];
}

function isLangSpecifier(specifier: string, lang: string): boolean {
  const normalized = specifier.replace(/\\/g, '/');
  return (
    normalized === `./${lang}` ||
    normalized.startsWith(`./${lang}/`) ||
    normalized.endsWith(`/${lang}`) ||
    normalized.includes(`/${lang}/`)
  );
}

async function resolveImportSpecifier(baseDir: vscode.Uri, specifier: string): Promise<vscode.Uri[]> {
  const normalized = specifier.replace(/\\/g, '/');
  const candidateStrings = [
    normalized,
    `${normalized}.json`,
    `${normalized}.ts`,
    `${normalized}.js`,
    `${normalized}/index.json`,
    `${normalized}/index.ts`,
    `${normalized}/index.js`,
  ];

  const found = new Set<string>();

  for (const candidate of candidateStrings) {
    const uri = vscode.Uri.joinPath(baseDir, ...candidate.split('/').filter(Boolean));

    if (!(await fileExists(uri))) {
      continue;
    }

    if (await isDirectory(uri)) {
      const nested = await collectTranslationFilesRecursively(uri);
      for (const file of nested) {
        found.add(file.toString());
      }
      continue;
    }

    if (isSupportedTranslationFile(uri)) {
      found.add(uri.toString());
    }
  }

  return [...found].map((value) => vscode.Uri.parse(value));
}

async function collectTranslationFilesRecursively(dir: vscode.Uri): Promise<vscode.Uri[]> {
  const entries = await vscode.workspace.fs.readDirectory(dir);
  const files: vscode.Uri[] = [];

  for (const [name, fileType] of entries) {
    const uri = vscode.Uri.joinPath(dir, name);
    if (fileType === vscode.FileType.Directory) {
      const nested = await collectTranslationFilesRecursively(uri);
      files.push(...nested);
      continue;
    }

    if (fileType === vscode.FileType.File && isSupportedTranslationFile(uri)) {
      files.push(uri);
    }
  }

  return files;
}

async function isDirectory(uri: vscode.Uri): Promise<boolean> {
  try {
    const stat = await vscode.workspace.fs.stat(uri);
    return stat.type === vscode.FileType.Directory;
  } catch {
    return false;
  }
}

function isScriptFile(uri: vscode.Uri): boolean {
  const ext = lowerExt(uri);
  return ext === '.ts' || ext === '.js' || ext === '.mjs' || ext === '.cjs';
}

function isSupportedTranslationFile(uri: vscode.Uri): boolean {
  const ext = lowerExt(uri);
  return ext === '.json' || ext === '.ts' || ext === '.js' || ext === '.mjs' || ext === '.cjs';
}

function lowerExt(uri: vscode.Uri): string {
  const parts = uri.path.split('/');
  const name = parts[parts.length - 1] ?? '';
  const dot = name.lastIndexOf('.');
  if (dot < 0) {
    return '';
  }
  return name.slice(dot).toLowerCase();
}

function publishDiagnostics(result: AnalysisResult, collection: vscode.DiagnosticCollection): void {
  const byFile = new Map<string, vscode.Diagnostic[]>();

  for (const literal of result.untranslated) {
    const key = literal.uri.toString();
    const diagnostics = byFile.get(key) ?? [];

    diagnostics.push(
      new vscode.Diagnostic(
        literal.range,
        `Potential untranslated user-facing text: "${truncate(literal.text, 60)}"`,
        vscode.DiagnosticSeverity.Warning
      )
    );

    byFile.set(key, diagnostics);
  }

  const missingLanguagesByKey = new Map<string, string[]>();
  const emptyLanguagesByKey = new Map<string, string[]>();
  for (const [lang, keys] of result.missingByLanguage.entries()) {
    for (const key of keys) {
      const list = missingLanguagesByKey.get(key) ?? [];
      list.push(lang);
      missingLanguagesByKey.set(key, list);
    }
  }

  for (const [lang, keys] of result.emptyByLanguage.entries()) {
    for (const key of keys) {
      const list = emptyLanguagesByKey.get(key) ?? [];
      list.push(lang);
      emptyLanguagesByKey.set(key, list);
    }
  }

  for (const usage of result.missingUsages) {
    const key = usage.uri.toString();
    const diagnostics = byFile.get(key) ?? [];
    const missingLangs = missingLanguagesByKey.get(usage.key) ?? [];

    diagnostics.push(
      new vscode.Diagnostic(
        usage.range,
        `Missing translation key "${usage.key}" in language(s): ${missingLangs.join(', ') || 'unknown'}`,
        vscode.DiagnosticSeverity.Error
      )
    );

    byFile.set(key, diagnostics);
  }

  for (const usage of result.emptyUsages) {
    const key = usage.uri.toString();
    const diagnostics = byFile.get(key) ?? [];
    const emptyLangs = emptyLanguagesByKey.get(usage.key) ?? [];

    diagnostics.push(
      new vscode.Diagnostic(
        usage.range,
        `Translation key "${usage.key}" has empty value in language(s): ${emptyLangs.join(', ') || 'unknown'}`,
        vscode.DiagnosticSeverity.Warning
      )
    );

    byFile.set(key, diagnostics);
  }

  for (const usage of result.partialKeyUsages) {
    const key = usage.uri.toString();
    const diagnostics = byFile.get(key) ?? [];

    diagnostics.push(
      new vscode.Diagnostic(
        usage.range,
        `Dynamic/partial translation key "${usage.key}" could not be statically validated (warning only).`,
        vscode.DiagnosticSeverity.Warning
      )
    );

    byFile.set(key, diagnostics);
  }

  collection.clear();
  for (const [uriString, diagnostics] of byFile.entries()) {
    collection.set(vscode.Uri.parse(uriString), diagnostics);
  }
}

function renderReport(result: AnalysisResult, settings: Settings, output: vscode.OutputChannel): void {
  output.clear();
  output.appendLine('=== Translation Doctor Report ===');
  output.appendLine(`Scanned languages: ${settings.languages.join(', ')}`);
  output.appendLine('Loaded translation files by language:');
  for (const lang of settings.languages) {
    output.appendLine(`  - ${lang}: ${result.loadedFilesByLanguage.get(lang) ?? 0}`);
    const notes = result.detectionNotesByLanguage.get(lang) ?? [];
    for (const note of notes) {
      output.appendLine(`    * ${note}`);
    }
  }
  output.appendLine('');

  if (result.missingTranslationFiles.length > 0) {
    output.appendLine('Missing translation files:');
    for (const missingFile of result.missingTranslationFiles) {
      output.appendLine(`  - ${missingFile}`);
    }
    output.appendLine('');
  }

  output.appendLine(`Potential untranslated literals: ${result.untranslated.length}`);
  for (const finding of result.untranslated.slice(0, 500)) {
    output.appendLine(
      `  - ${vscode.workspace.asRelativePath(finding.uri)}:${finding.line}:${finding.column} -> "${truncate(finding.text, 100)}"`
    );
  }
  if (result.untranslated.length > 500) {
    output.appendLine(`  ...and ${result.untranslated.length - 500} more`);
  }
  output.appendLine('');

  output.appendLine(`Dynamic/partial key usages (warning only): ${result.partialKeyUsages.length}`);
  for (const usage of result.partialKeyUsages.slice(0, 500)) {
    output.appendLine(
      `  - ${vscode.workspace.asRelativePath(usage.uri)}:${usage.line}:${usage.column} -> ${usage.key}`
    );
  }
  if (result.partialKeyUsages.length > 500) {
    output.appendLine(`  ...and ${result.partialKeyUsages.length - 500} more`);
  }
  output.appendLine('');

  output.appendLine('Missing keys by language:');
  for (const [lang, keys] of result.missingByLanguage.entries()) {
    output.appendLine(`  ${lang}: ${keys.length}`);
    for (const key of keys.slice(0, 500)) {
      output.appendLine(`    - ${key}`);
    }
    if (keys.length > 500) {
      output.appendLine(`    ...and ${keys.length - 500} more`);
    }
  }

  output.appendLine('');
  output.appendLine('Empty translation values by language:');
  for (const [lang, keys] of result.emptyByLanguage.entries()) {
    output.appendLine(`  ${lang}: ${keys.length}`);
    for (const key of keys.slice(0, 500)) {
      output.appendLine(`    - ${key}`);
    }
    if (keys.length > 500) {
      output.appendLine(`    ...and ${keys.length - 500} more`);
    }
  }

  output.show(true);
}

async function writeMarkdownReport(
  result: AnalysisResult,
  settings: Settings
): Promise<{ uri?: vscode.Uri; error?: string }> {
  const root = vscode.workspace.workspaceFolders?.[0]?.uri;
  if (!root) {
    return { error: 'No workspace folder is open.' };
  }

  const reportUri = vscode.Uri.joinPath(root, REPORT_FILE);
  const missingLanguagesByKey = buildLanguagesByKey(result.missingByLanguage);
  const emptyLanguagesByKey = buildLanguagesByKey(result.emptyByLanguage);
  const pages = new Map<string, ReportEntry[]>();

  for (const usages of result.keyUsages.values()) {
    for (const usage of usages) {
      const missing = missingLanguagesByKey.get(usage.key) ?? [];
      const empty = emptyLanguagesByKey.get(usage.key) ?? [];
      if (missing.length === 0 && empty.length === 0) {
        continue;
      }

      const page = vscode.workspace.asRelativePath(usage.uri);
      const list = pages.get(page) ?? [];
      list.push({ line: usage.line, key: usage.key, missing, empty, dynamic: false });
      pages.set(page, list);
    }
  }

  for (const usage of result.partialKeyUsages) {
    const page = vscode.workspace.asRelativePath(usage.uri);
    const list = pages.get(page) ?? [];
    list.push({ line: usage.line, key: usage.key, missing: [], empty: [], dynamic: true });
    pages.set(page, list);
  }

  for (const list of pages.values()) {
    list.sort((a, b) => (a.line === b.line ? a.key.localeCompare(b.key) : a.line - b.line));
  }

  const now = new Date().toISOString();
  const lines: string[] = [];
  lines.push('# Translation Report');
  lines.push('');
  lines.push(`Generated: ${now}`);
  lines.push(`Languages: ${settings.languages.join(', ')}`);
  lines.push('');
  lines.push('## Loaded Translation Files');
  lines.push('');
  for (const lang of settings.languages) {
    lines.push(`- ${lang}: ${result.loadedFilesByLanguage.get(lang) ?? 0}`);
    const notes = result.detectionNotesByLanguage.get(lang) ?? [];
    for (const note of notes) {
      lines.push(`  - ${note}`);
    }
  }
  lines.push('');

  if (result.missingTranslationFiles.length > 0) {
    lines.push('## Missing Translation Sources');
    lines.push('');
    for (const item of result.missingTranslationFiles) {
      lines.push(`- ${item}`);
    }
    lines.push('');
  }

  if (pages.size === 0) {
    lines.push('## Summary');
    lines.push('');
    lines.push('No missing translation keys, empty translation values, or dynamic/partial key usages were found in used keys.');
  } else {
    lines.push('## Issues Tree');
    lines.push('');

    const tree = buildIssuesTree(pages);
    appendIssuesTreeLines(lines, tree, '');
    lines.push('');
  }

  const uniqueMissing = new Set<string>();
  const uniqueEmpty = new Set<string>();
  for (const keys of result.missingByLanguage.values()) {
    for (const key of keys) {
      uniqueMissing.add(key);
    }
  }
  for (const keys of result.emptyByLanguage.values()) {
    for (const key of keys) {
      uniqueEmpty.add(key);
    }
  }

  lines.push('## Totals');
  lines.push('');
  lines.push(`- Pages with issues: ${pages.size}`);
  lines.push(`- Missing keys (unique): ${uniqueMissing.size}`);
  lines.push(`- Empty value keys (unique): ${uniqueEmpty.size}`);
  lines.push(`- Dynamic/partial key usages (warning only): ${result.partialKeyUsages.length}`);
  lines.push(`- Potential untranslated literals: ${result.untranslated.length}`);

  try {
    await vscode.workspace.fs.writeFile(reportUri, new TextEncoder().encode(`${lines.join('\n')}\n`));
    return { uri: reportUri };
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown write error';
    return { error: message };
  }
}

type ReportEntry = {
  line: number;
  key: string;
  missing: string[];
  empty: string[];
  dynamic: boolean;
};

type IssuesTreeNode = {
  name: string;
  isFile: boolean;
  children: Map<string, IssuesTreeNode>;
  entries: ReportEntry[];
};

function buildIssuesTree(pages: Map<string, ReportEntry[]>): IssuesTreeNode {
  const root: IssuesTreeNode = {
    name: 'workspace',
    isFile: false,
    children: new Map<string, IssuesTreeNode>(),
    entries: [],
  };

  for (const [page, entries] of pages.entries()) {
    const normalized = page.replace(/\\/g, '/');
    const parts = normalized.split('/').filter(Boolean);
    if (parts.length === 0) {
      continue;
    }

    let current = root;
    for (let i = 0; i < parts.length; i += 1) {
      const part = parts[i];
      const isFile = i === parts.length - 1;
      let child = current.children.get(part);
      if (!child) {
        child = {
          name: part,
          isFile,
          children: new Map<string, IssuesTreeNode>(),
          entries: [],
        };
        current.children.set(part, child);
      }
      if (isFile) {
        child.isFile = true;
      }
      current = child;
    }

    current.entries.push(...entries);
    current.entries.sort((a, b) => (a.line === b.line ? a.key.localeCompare(b.key) : a.line - b.line));
  }

  return root;
}

function appendIssuesTreeLines(lines: string[], node: IssuesTreeNode, indent: string): void {
  const children = [...node.children.values()].sort((a, b) => {
    if (a.isFile !== b.isFile) {
      return a.isFile ? 1 : -1;
    }
    return a.name.localeCompare(b.name);
  });

  for (const child of children) {
    const suffix = child.isFile ? '' : '/';
    lines.push(`${indent}- ${child.name}${suffix}`);

    if (child.isFile && child.entries.length > 0) {
      for (const entry of child.entries) {
        lines.push(`${indent}  - line ${entry.line}: ${entry.key} (${formatEntryIssues(entry)})`);
      }
    }

    appendIssuesTreeLines(lines, child, `${indent}  `);
  }
}

function formatEntryIssues(entry: ReportEntry): string {
  if (entry.dynamic) {
    return 'dynamic/partial key (warning only)';
  }

  const issues: string[] = [];
  if (entry.missing.length > 0) {
    issues.push(`missing in: ${entry.missing.join(', ')}`);
  }
  if (entry.empty.length > 0) {
    issues.push(`empty value in: ${entry.empty.join(', ')}`);
  }
  return issues.join(' | ');
}

function buildLanguagesByKey(byLanguage: Map<string, string[]>): Map<string, string[]> {
  const output = new Map<string, string[]>();

  for (const [lang, keys] of byLanguage.entries()) {
    for (const key of keys) {
      const list = output.get(key) ?? [];
      list.push(lang);
      output.set(key, list);
    }
  }

  for (const [key, langs] of output.entries()) {
    output.set(key, [...new Set(langs)].sort((a, b) => a.localeCompare(b)));
  }

  return output;
}

function isPartialTranslationKey(key: string): boolean {
  const trimmed = key.trim();
  return trimmed.endsWith('.') || trimmed.endsWith(':');
}

function parseSourceFile(
  uri: vscode.Uri,
  text: string,
  translationFunctions: string[],
  minLiteralLength: number
): { keyUsages: KeyUsage[]; untranslated: UntranslatedLiteral[] } {
  const keyUsages: KeyUsage[] = [];
  const translationArgumentRanges: Array<{ start: number; end: number }> = [];

  for (const fnName of translationFunctions) {
    const escaped = escapeRegex(fnName);
    // Require a non-identifier boundary before function name so calls like select('id')
    // are not mistaken as t('id').
    const regex = new RegExp(`(?:^|[^\\w$])(${escaped})\\s*\\(\\s*(["'])([\\s\\S]*?)\\2`, 'g');

    for (const match of text.matchAll(regex)) {
      const full = match[0] ?? '';
      const calledName = (match[1] ?? '').trim();
      const key = (match[3] ?? '').trim();
      const fullStart = match.index ?? -1;

      if (fullStart < 0 || !key || key.includes('${')) {
        continue;
      }

      // Ignore non-linguistic literals such as pure numbers/time tokens (e.g. 00:00).
      if (!/[A-Za-z\u0600-\u06FF]/.test(key)) {
        continue;
      }

      const callLine = currentLineText(text, fullStart).toLowerCase();
      if (calledName === 'import' || /\bimport\s*\(/.test(callLine)) {
        continue;
      }

      const keyStartOffset = full.indexOf(key);
      if (keyStartOffset < 0) {
        continue;
      }

      const start = fullStart + keyStartOffset;
      const end = start + key.length;
      translationArgumentRanges.push({ start, end });

      const range = rangeFromOffsets(text, start, end);
      keyUsages.push({
        key,
        uri,
        line: range.start.line + 1,
        column: range.start.character + 1,
        range,
      });
    }
  }

  const untranslated: UntranslatedLiteral[] = [];
  const stringRegex = /(["'`])((?:\\.|(?!\1)[\s\S])*?)\1/g;

  for (const match of text.matchAll(stringRegex)) {
    const value = match[2] ?? '';
    if (!value || value.includes('${')) {
      continue;
    }

    const literalStart = (match.index ?? -1) + 1;
    const literalEnd = literalStart + value.length;

    if (literalStart < 0 || overlapsAnyRange(literalStart, literalEnd, translationArgumentRanges)) {
      continue;
    }

    if (!looksLikeUserFacingText(value, minLiteralLength)) {
      continue;
    }

    if (!isUiFacingLiteral(text, literalStart, literalEnd, value)) {
      continue;
    }

    const range = rangeFromOffsets(text, literalStart, literalEnd);
    untranslated.push({
      text: value.trim(),
      uri,
      line: range.start.line + 1,
      column: range.start.character + 1,
      range,
    });
  }

  return { keyUsages, untranslated };
}

function parseTranslationKeys(jsonText: string): TranslationParseResult {
  const parsed = JSON.parse(jsonText) as unknown;
  const keys = new Set<string>();
  const emptyKeys = new Set<string>();

  collectKeyStates(parsed, '', keys, emptyKeys);
  return { keys, emptyKeys };
}

function parseTranslationKeysByExtension(raw: string, ext: string): TranslationParseResult {
  if (ext === '.json') {
    try {
      return parseTranslationKeys(raw);
    } catch {
      return { keys: new Set<string>(), emptyKeys: new Set<string>() };
    }
  }

  if (ext === '.ts' || ext === '.js' || ext === '.mjs' || ext === '.cjs') {
    return parseScriptTranslationKeys(raw);
  }

  return { keys: new Set<string>(), emptyKeys: new Set<string>() };
}

function parseScriptTranslationKeys(source: string): TranslationParseResult {
  const keys = new Set<string>();
  const emptyKeys = new Set<string>();
  const candidates = extractTopLevelObjectLiterals(source);

  for (const objectLiteral of candidates) {
    const parsed = parseObjectLiteral(objectLiteral);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      continue;
    }
    collectKeyStates(parsed, '', keys, emptyKeys);
  }

  return { keys, emptyKeys };
}

function extractTopLevelObjectLiterals(source: string): string[] {
  const objects: string[] = [];
  const patterns = [
    /export\s+default\s*\{/g,
    /export\s+const\s+[A-Za-z_$][\w$]*\s*=\s*\{/g,
    /(?:const|let|var)\s+[A-Za-z_$][\w$]*\s*=\s*\{/g,
  ];

  for (const pattern of patterns) {
    for (const match of source.matchAll(pattern)) {
      const marker = match[0] ?? '';
      const markerStart = match.index ?? -1;
      if (markerStart < 0) {
        continue;
      }

      const objectStart = markerStart + marker.lastIndexOf('{');
      if (objectStart < 0 || source[objectStart] !== '{') {
        continue;
      }

      const objectEnd = findMatchingBrace(source, objectStart);
      if (objectEnd < 0) {
        continue;
      }

      objects.push(source.slice(objectStart, objectEnd + 1));
    }
  }

  return objects;
}

function findMatchingBrace(text: string, start: number): number {
  let depth = 0;
  let i = start;

  while (i < text.length) {
    const ch = text[i];
    if (ch === '\'' || ch === '"') {
      i = skipQuoted(text, i);
      continue;
    }

    if (ch === '/' && text[i + 1] === '/') {
      i += 2;
      while (i < text.length && text[i] !== '\n') {
        i += 1;
      }
      continue;
    }

    if (ch === '/' && text[i + 1] === '*') {
      i += 2;
      while (i + 1 < text.length && !(text[i] === '*' && text[i + 1] === '/')) {
        i += 1;
      }
      i += 2;
      continue;
    }

    if (ch === '{') {
      depth += 1;
    } else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        return i;
      }
    }

    i += 1;
  }

  return -1;
}

function skipQuoted(text: string, start: number): number {
  const quote = text[start];
  let i = start + 1;
  while (i < text.length) {
    if (text[i] === '\\') {
      i += 2;
      continue;
    }
    if (text[i] === quote) {
      return i + 1;
    }
    i += 1;
  }
  return i;
}

function parseObjectLiteral(objectLiteral: string): Record<string, unknown> | undefined {
  // Convert a JS object-literal subset to JSON safely enough for translation objects.
  const normalized = objectLiteral
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/.*$/gm, '$1')
    .replace(/([,{]\s*)([A-Za-z_$][\w$-]*)\s*:/g, '$1"$2":')
    .replace(/,\s*([}\]])/g, '$1');

  try {
    return JSON.parse(normalized) as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

function collectKeyStates(value: unknown, parent: string, keys: Set<string>, emptyKeys: Set<string>): void {
  if (!value || typeof value !== 'object') {
    if (parent) {
      keys.add(parent);
      if (isEmptyTranslationValue(value)) {
        emptyKeys.add(parent);
      }
    }
    return;
  }

  if (Array.isArray(value)) {
    if (parent) {
      keys.add(parent);
      if (value.length === 0) {
        emptyKeys.add(parent);
      }
    }
    return;
  }

  for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
    const fullKey = parent ? `${parent}.${key}` : key;
    if (nested && typeof nested === 'object' && !Array.isArray(nested)) {
      collectKeyStates(nested, fullKey, keys, emptyKeys);
      continue;
    }

    keys.add(fullKey);
    if (isEmptyTranslationValue(nested)) {
      emptyKeys.add(fullKey);
    }
  }
}

function isEmptyTranslationValue(value: unknown): boolean {
  if (value === null || value === undefined) {
    return true;
  }

  if (typeof value === 'string') {
    return value.trim().length === 0;
  }

  return false;
}

function looksLikeUserFacingText(text: string, minLength: number): boolean {
  const trimmed = text.trim();

  if (trimmed.length < minLength) {
    return false;
  }

  if (!/[A-Za-z\u0600-\u06FF]/.test(trimmed)) {
    return false;
  }

  if (/^(https?:\/\/|\.?\.\/|\/)/.test(trimmed)) {
    return false;
  }

  if (/^[#.]?[A-Za-z0-9_.-]+$/.test(trimmed) && !/\s/.test(trimmed)) {
    if (/^[a-z0-9_.-]+$/i.test(trimmed) && (trimmed.includes('.') || trimmed.includes('/') || trimmed.includes('_'))) {
      return false;
    }
  }

  if (/^[A-Z0-9_]+$/.test(trimmed)) {
    return false;
  }

  return true;
}

function isUiFacingLiteral(source: string, start: number, end: number, value: string): boolean {
  const contextStart = Math.max(0, start - 140);
  const contextEnd = Math.min(source.length, end + 140);
  const context = source.slice(contextStart, contextEnd);
  const before = source.slice(contextStart, start);
  const after = source.slice(end, contextEnd);
  const line = currentLineText(source, start).toLowerCase();
  const trimmed = value.trim();

  // Hard negatives: SQL-like or data-query chains should not be flagged as untranslated UI text.
  if (isLikelyQueryLiteral(context, trimmed)) {
    return false;
  }

  // JSX text content between tags: <div>Hello</div>
  if (/>\s*$/.test(before) && /^\s*</.test(after) && /[A-Za-z\u0600-\u06FF]/.test(trimmed)) {
    return true;
  }

  // Common user-facing JSX/HTML props.
  if (/(placeholder|title|alt|aria-label|label|helpertext|errortext|caption|tooltip|subtitle)\s*=\s*$/.test(before.toLowerCase())) {
    return true;
  }

  // UI-oriented variable names in TS/JS.
  if (/(const|let|var)\s+\w*(message|error|label|title|description|tooltip|caption|placeholder|subtitle|helper)\w*\s*=/.test(line)) {
    return true;
  }

  // Typical display/toast/error functions.
  if (/(toast|notify|snackbar|showerror|showmessage|alerterror|seterror|setmessage|sethelpertext|setvalidationerror|alert)\s*\(/.test(before.toLowerCase())) {
    return true;
  }

  // Error messages are commonly shown to users in UI flows.
  if (/throw\s+new\s+error\s*\(/.test(line)) {
    return true;
  }

  return false;
}

function isLikelyQueryLiteral(context: string, value: string): boolean {
  const loweredContext = context.toLowerCase();
  const loweredValue = value.toLowerCase();

  if (/\.(from|select|eq|neq|lt|lte|gt|gte|order|limit|range|insert|update|upsert|delete|rpc)\s*\($/.test(loweredContext.trim())) {
    return true;
  }

  if (/\b(select|from|where|join|group\s+by|order\s+by|insert\s+into|update\s+\w+|delete\s+from)\b/.test(loweredValue)) {
    return true;
  }

  if (/^[a-z_][a-z0-9_]*(\s*,\s*[a-z_][a-z0-9_]*)*$/.test(loweredValue)) {
    return true;
  }

  return false;
}

function currentLineText(source: string, offset: number): string {
  const start = source.lastIndexOf('\n', Math.max(0, offset - 1));
  const end = source.indexOf('\n', offset);
  const lineStart = start < 0 ? 0 : start + 1;
  const lineEnd = end < 0 ? source.length : end;
  return source.slice(lineStart, lineEnd);
}

function overlapsAnyRange(start: number, end: number, ranges: Array<{ start: number; end: number }>): boolean {
  for (const range of ranges) {
    if (start < range.end && end > range.start) {
      return true;
    }
  }
  return false;
}

function rangeFromOffsets(text: string, startOffset: number, endOffset: number): vscode.Range {
  return new vscode.Range(positionFromOffset(text, startOffset), positionFromOffset(text, endOffset));
}

function positionFromOffset(text: string, offset: number): vscode.Position {
  const bounded = Math.max(0, Math.min(offset, text.length));
  let line = 0;
  let lastLineStart = 0;

  for (let i = 0; i < bounded; i += 1) {
    if (text.charCodeAt(i) === 10) {
      line += 1;
      lastLineStart = i + 1;
    }
  }

  return new vscode.Position(line, bounded - lastLineStart);
}

async function readText(uri: vscode.Uri): Promise<string> {
  const raw = await vscode.workspace.fs.readFile(uri);
  return new TextDecoder('utf-8').decode(raw);
}

function splitCsv(value: string): string[] {
  return value
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean);
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function truncate(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max - 1)}...` : value;
}
