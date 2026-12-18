/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Equinor ASA
 *  Copyright (c) Microsoft Corporation. All rights reserved. [vscode-extension-samples]
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import {
    createConnection,
    TextDocuments,
    ProposedFeatures,
    InitializeParams,
    DidChangeConfigurationNotification,
    TextDocumentSyncKind,
    InitializeResult,
    FoldingRange,
    DocumentSymbol,
    CompletionItem,
    LocationLink,
    Location,
    DidChangeWatchedFilesNotification,
    CompletionParams,
    Diagnostic,
    DiagnosticSeverity,
} from "vscode-languageserver/node";

import { TextDocument } from "vscode-languageserver-textdocument";
import {
    ILanguageService,
    createLanguageService,
} from "./language-service/index";
import { SettingsManager } from "./settings";
import { DocumentProvider } from "./documentProvider";
import * as protocol from "./protocol";
import * as path from "path";
import { ScgContextManager } from "./scgContextManager";
import { offsetToPositionRange } from "./util/converter";
import {
    ScgContext,
    SepticContext,
    SepticMetaInfoProvider,
    SepticCnfg,
    compareCnfgs,
    removeDefaultLines,
    scgConfigFromYAML,
    SepticDiagnosticCode,
} from "@equinor/septic-config-lib";
import { getIgnorePatterns, getIgnoredCodes } from "./ignorePath";
import { ContextManager } from "./contextManager";
import { findLayoutFileIssues, findSourceFileIssues } from "./util/caseCheck";
import { DiagnosticPublicationTracker } from "./util/diagnosticPublication";

// Create a connection for the server, using Node's IPC as a transport.
// Also include all preview / proposed LSP features.
const connection = createConnection(ProposedFeatures.all);

// Create a simple text document manager.
const documents: TextDocuments<TextDocument> = new TextDocuments(TextDocument);

const settingsManager = new SettingsManager(connection);

const documentProvider = new DocumentProvider(
    connection,
    documents,
    settingsManager,
);

const langService: ILanguageService = createLanguageService(
    settingsManager,
    documentProvider,
);

const diagnosticPublications = new DiagnosticPublicationTracker();

function sendDiagnosticsIfCurrent(
    uri: string,
    publication: symbol,
    diagnostics: Diagnostic[],
    contextPublication?: { uri: string; token: symbol },
): void {
    if (
        !diagnosticPublications.isCurrent(uri, publication) ||
        (contextPublication &&
            !diagnosticPublications.isCurrent(
                contextPublication.uri,
                contextPublication.token,
            ))
    ) {
        return;
    }
    connection.sendDiagnostics({ uri, diagnostics });
    diagnosticPublications.finish(uri, publication);
}

const scgContextManager = new ScgContextManager(
    documentProvider,
    langService.cnfgProvider,
);

const contextManager = new ContextManager(
    langService.cnfgProvider,
    scgContextManager,
    documentProvider,
);

let hasConfigurationCapability = true;
let hasWorkspaceFolderCapability = false;

async function publishDiagnosticsScgContext(
    context: ScgContext,
    initialPublication?: { uri: string; token: symbol },
): Promise<void> {
    const yamlUri = context.filePath;
    diagnosticPublications.registerContext(yamlUri, context.files);
    const publications = new Map<string, symbol>();
    for (const uri of context.files) {
        publications.set(
            uri,
            initialPublication?.uri === uri
                ? initialPublication.token
                : diagnosticPublications.begin(uri),
        );
    }
    const yamlPublication =
        initialPublication?.uri === yamlUri
            ? initialPublication.token
            : diagnosticPublications.begin(yamlUri);
    if (
        initialPublication &&
        !publications.has(initialPublication.uri) &&
        initialPublication.uri !== yamlUri
    ) {
        diagnosticPublications.finish(
            initialPublication.uri,
            initialPublication.token,
        );
    }

    await context.load();
    const ignorePatterns = await getIgnorePatterns(connection, settingsManager);
    const diagnosticsPromises = context.files.map(async (uri) => {
        const publication = publications.get(uri);
        if (!publication) {
            return;
        }
        const codes = getIgnoredCodes(uri, ignorePatterns);
        if (codes !== undefined && codes.length == 0) {
            sendDiagnosticsIfCurrent(uri, publication, [], {
                uri: yamlUri,
                token: yamlPublication,
            });
            return;
        }
        let diagnostics = await langService.provideDiagnostics(
            uri,
            context,
            true,
        );
        if (codes) {
            diagnostics = diagnostics.filter(
                (diag) => diag.code && !codes.includes(diag.code as string),
            );
        }
        sendDiagnosticsIfCurrent(uri, publication, diagnostics, {
            uri: yamlUri,
            token: yamlPublication,
        });
    });

    await Promise.all(diagnosticsPromises);

    await publishCaseDiscrepancyDiagnostics(context, yamlPublication);
    diagnosticPublications.finish(yamlUri, yamlPublication);
}

async function publishCaseDiscrepancyDiagnostics(
    context: ScgContext,
    publication: symbol,
): Promise<void> {
    const yamlUri = context.filePath;
    if (!diagnosticPublications.isCurrent(yamlUri, publication)) {
        return;
    }
    const ignorePatterns = await getIgnorePatterns(connection, settingsManager);
    const codes = getIgnoredCodes(yamlUri, ignorePatterns);
    if (codes !== undefined && codes.length === 0) {
        return;
    }

    const doc = await documentProvider.getDocument(yamlUri);
    if (!doc) {
        return;
    }

    const text = doc.getText();
    let scgConfig;
    try {
        scgConfig = scgConfigFromYAML(text);
    } catch {
        return;
    }
    const templatepath = scgConfig.templatepath;

    const templateDirUri = yamlUri.startsWith("file:")
        ? new URL(templatepath + "/", new URL(".", new URL(yamlUri))).href
        : path.join(path.dirname(yamlUri), templatepath);

    const dirEntries = await connection
        .sendRequest(protocol.fsReadDir, {
            uri: templateDirUri,
        })
        .catch(() => []);

    const layoutNames = scgConfig.layout.map((layout) => layout.name);
    const sourcePaths = (scgConfig.sources ?? []).flatMap(({ filename }) =>
        Array.isArray(filename) ? filename : [filename],
    );
    const sourceDirEntries = new Map<string, string[]>();
    for (const sourcePath of sourcePaths) {
        const sourceDir = path.posix.dirname(sourcePath.replace(/\\/g, "/"));
        const sourceDirUri = yamlUri.startsWith("file:")
            ? new URL(
                  sourceDir === "." ? "./" : `${sourceDir}/`,
                  new URL(".", new URL(yamlUri)),
              ).href
            : path.resolve(path.dirname(yamlUri), path.dirname(sourcePath));
        try {
            sourceDirEntries.set(
                sourcePath,
                await connection.sendRequest(protocol.fsReadDir, {
                    uri: sourceDirUri,
                }),
            );
        } catch {
            sourceDirEntries.set(sourcePath, []);
        }
    }

    const discrepancies = [
        ...findLayoutFileIssues(layoutNames, dirEntries, text),
        ...findSourceFileIssues(sourcePaths, sourceDirEntries, text),
    ];

    let diagnostics: Diagnostic[] = discrepancies.map((d) => ({
        severity:
            d.kind === "missing"
                ? DiagnosticSeverity.Error
                : DiagnosticSeverity.Warning,
        range: {
            start: doc.positionAt(d.offset),
            end: doc.positionAt(d.offset + d.fileName.length),
        },
        message:
            d.kind === "missing"
                ? `File '${d.fileName}' does not exist.`
                : `Case discrepancy in file path: '${d.fileName}' does not match actual file '${d.actualName}'. This will fail on case-sensitive file systems (Linux).`,
        code:
            d.kind === "missing"
                ? SepticDiagnosticCode.missingFilePath
                : SepticDiagnosticCode.caseDiscrepancyPath,
        source: "septic",
    }));

    if (codes) {
        diagnostics = diagnostics.filter(
            (diag) => diag.code && !codes.includes(diag.code as string),
        );
    }

    sendDiagnosticsIfCurrent(yamlUri, publication, diagnostics);
}

async function publishDiagnosticsCnfg(
    cnfg: SepticCnfg,
    publication = diagnosticPublications.begin(cnfg.uri),
): Promise<void> {
    const ignorePatterns = await getIgnorePatterns(connection, settingsManager);
    const codes = getIgnoredCodes(cnfg.uri, ignorePatterns);
    if (codes !== undefined && codes.length == 0) {
        sendDiagnosticsIfCurrent(cnfg.uri, publication, []);
        return;
    }
    await cnfg.updateObjectParents();
    let diagnostics = await langService.provideDiagnostics(cnfg.uri, cnfg);
    if (codes) {
        diagnostics = diagnostics.filter(
            (diag) => diag.code && !codes.includes(diag.code as string),
        );
    }
    sendDiagnosticsIfCurrent(cnfg.uri, publication, diagnostics);
}

async function publishDiagnostics(uri: string) {
    const publication = diagnosticPublications.begin(uri);
    const context: SepticContext | undefined =
        await contextManager.getContext(uri);
    if (!context) {
        diagnosticPublications.finish(uri, publication);
        return;
    }
    if (!diagnosticPublications.isCurrent(uri, publication)) {
        return;
    }
    if (context instanceof ScgContext) {
        publishDiagnosticsScgContext(context, { uri, token: publication });
        return;
    }
    publishDiagnosticsCnfg(context as SepticCnfg, publication);
}

async function updateAllDiagnostics() {
    for (const context of await contextManager.getAllContexts()) {
        const uri =
            context instanceof ScgContext
                ? context.filePath
                : (context as SepticCnfg).uri;
        publishDiagnostics(uri);
    }
}

async function updateDiagnosticsAllStandaloneCnfgs() {
    for (const context of await contextManager.getAllContexts()) {
        if (context instanceof SepticCnfg) {
            publishDiagnostics(context.uri);
        }
    }
}

connection.onRequest(protocol.opcTagList, async (param) => {
    const context: SepticContext | undefined = await contextManager.getContext(
        param.uri,
    );
    if (!context) {
        return "";
    }
    const list = langService.provideOpcTagList(context);
    return list;
});

connection.onRequest(protocol.cylceReport, async (param) => {
    const context: SepticContext | undefined =
        await scgContextManager.getContext(param.uri);
    if (!context) {
        return "";
    }
    const report = await langService.provideCycleReport(param.uri, context);
    return report;
});

connection.onRequest(protocol.compareCnfg, async (param) => {
    const prevCnfg: SepticCnfg | undefined = await langService.cnfgProvider.get(
        param.prevVersion,
    );
    const currentCnfg: SepticCnfg | undefined =
        await langService.cnfgProvider.get(param.currentVersion);
    if (!prevCnfg || !currentCnfg) {
        return "";
    }
    return compareCnfgs(prevCnfg, currentCnfg, param.settingsFile);
});

connection.onRequest(protocol.removeDefaults, async (param) => {
    const cnfg: SepticCnfg | undefined = await langService.cnfgProvider.get(
        param.uri,
    );
    if (!cnfg) {
        return "";
    }
    return removeDefaultLines(cnfg);
});

connection.onRequest(protocol.contexts, async () => {
    const contexts = scgContextManager.getAllContexts().map((val) => val.name);
    for (const uri of documentProvider.getAllDocumentUris()) {
        const context = await scgContextManager.getContext(uri);
        if (!context && uri.endsWith(".cnfg")) {
            contexts.push(uri);
        }
    }
    return contexts;
});

connection.onRequest(protocol.getContext, async (param) => {
    const context = await scgContextManager.getContext(param.uri);
    if (context) {
        return context.filePath;
    }
    if (param.uri.endsWith(".cnfg")) {
        return param.uri;
    }
    return "";
});

connection.onRequest(protocol.documentation, async () => {
    const metaInfo = SepticMetaInfoProvider.getInstance();
    return {
        objects: metaInfo.getObjectsDoc(),
        calcs: metaInfo.getCalcs(),
    };
});

connection.onRequest(protocol.variables.method, async (param) => {
    let context: SepticContext | undefined = await scgContextManager.getContext(
        param.uri,
    );
    if (!context) {
        context = await langService.cnfgProvider.get(param.uri);
        if (!context) {
            return undefined;
        }
    }
    return context
        .getObjectsByType("Evr", "Cvr", "Dvr", "Tvr", "Mvr")
        .map((xvr) => {
            const description: string =
                xvr.getAttributeFirstValue("Text1") ?? "None";
            return {
                name: xvr.identifier?.id,
                description: description,
                type: xvr.type,
            };
        });
});

connection.onRequest(protocol.getFunctions.method, async (param) => {
    const cnfg: SepticCnfg | undefined = await langService.cnfgProvider.get(
        param.uri,
    );
    if (!cnfg) {
        return [];
    }
    let context: SepticContext | undefined = await scgContextManager.getContext(
        param.uri,
    );
    if (context) {
        await context.load();
    } else {
        context = cnfg;
    }
    const functions = cnfg.getFunctions();

    return await Promise.all(
        functions.map(async (func) => {
            const inputs = await Promise.all(
                func.inputs.map(async (input) => {
                    const xvr = context
                        .getObjectsByIdentifier(input)
                        .filter((obj) => obj.isXvr)[0];
                    if (xvr) {
                        const doc = await documentProvider.getDocument(xvr.uri);
                        return {
                            name: input,
                            type: xvr.type,
                            pos: doc?.positionAt(xvr.start),
                            uri: xvr.uri,
                        };
                    }
                }),
            );
            const lines = await Promise.all(
                func.lines.map(async (line) => {
                    const doc = await documentProvider.getDocument(param.uri);
                    return {
                        name: line.name,
                        alg: line.alg,
                        doc: line.doc,
                        pos: doc?.positionAt(line.offset),
                        uri: line.uri,
                    };
                }),
            );
            return {
                name: func.name,
                lines: lines,
                inputs: inputs.filter((i) => !!i),
            };
        }),
    );
});

connection.onInitialize((params: InitializeParams) => {
    const capabilities = params.capabilities;
    // Does the client support the `workspace/configuration` request?
    // If not, we fall back using global settings.
    hasConfigurationCapability = !!(
        capabilities.workspace && !!capabilities.workspace.configuration
    );
    hasWorkspaceFolderCapability = !!(
        capabilities.workspace && !!capabilities.workspace.workspaceFolders
    );

    const result: InitializeResult = {
        capabilities: {
            textDocumentSync: TextDocumentSyncKind.Incremental,
            foldingRangeProvider: true,
            documentSymbolProvider: true,
            completionProvider: {
                resolveProvider: false,
                triggerCharacters: ["."],
            },
            definitionProvider: true,
            referencesProvider: true,
            declarationProvider: true,
            renameProvider: {
                prepareProvider: true,
            },
            hoverProvider: true,
            documentFormattingProvider: true,
            signatureHelpProvider: {
                triggerCharacters: [",", "("],
            },
            codeActionProvider: true,
        },
    };
    if (hasWorkspaceFolderCapability) {
        result.capabilities.workspace = {
            workspaceFolders: {
                supported: true,
            },
        };
    }
    return result;
});

connection.onInitialized(async () => {
    if (hasConfigurationCapability) {
        // Register for all configuration changes.
        connection.client.register(
            DidChangeConfigurationNotification.type,
            undefined,
        );
        connection.client.register(DidChangeWatchedFilesNotification.type);
    }
    if (hasWorkspaceFolderCapability) {
        connection.workspace.onDidChangeWorkspaceFolders(() => {
            connection.console.log("Workspace folder change event received.");
        });
    }
    await settingsManager.update();
    const yamlFiles = await connection.sendRequest(protocol.findYamlFiles, {});
    for (const file of yamlFiles) {
        scgContextManager.createScgContext(file);
    }
});

let eventBuffer = new Set<string>();

documentProvider.onDidChangeDoc((uri) => {
    diagnosticPublications.invalidate(uri);
    eventBuffer.add(uri);
});

setInterval(async () => {
    const pending = eventBuffer;
    eventBuffer = new Set<string>();
    const contexts = new Set<string>();
    for (const uri of pending) {
        const contextUris = scgContextManager
            .getContexts(uri)
            .map((context) => context.filePath);
        for (const contextUri of contextUris.length ? contextUris : [uri]) {
            if (!contexts.has(contextUri)) {
                contexts.add(contextUri);
                publishDiagnostics(contextUri);
            }
        }
    }
}, 200);

documentProvider.onDidCreateDoc(async (uri) => {
    diagnosticPublications.invalidate(uri);
    publishDiagnostics(uri);
});

documentProvider.onDidDeleteDoc(async (uri) => {
    diagnosticPublications.invalidate(uri);
    if (path.extname(uri) === ".cnfg") {
        connection.sendDiagnostics({ uri: uri, diagnostics: [] });
        eventBuffer.add(uri);
    }
});

scgContextManager.onDidUpdateContext(async (uri) => {
    const context = await scgContextManager.getContext(uri);
    if (!context) {
        return;
    }
    publishDiagnosticsScgContext(context);
    updateDiagnosticsAllStandaloneCnfgs();
});

scgContextManager.onDidDeleteContext(async () => {
    updateAllDiagnostics();
});

connection.onDidChangeConfiguration(() => {
    settingsManager.invalidate();
    updateAllDiagnostics();
});

connection.onFoldingRanges(async (params): Promise<FoldingRange[]> => {
    await settingsManager.getSettings();
    return langService.provideFoldingRanges(params);
});

connection.onDocumentSymbol(async (params): Promise<DocumentSymbol[]> => {
    return langService.provideDocumentSymbols(params);
});

connection.onCompletion(
    async (params: CompletionParams): Promise<CompletionItem[]> => {
        const context: SepticContext | undefined =
            await contextManager.getContext(params.textDocument.uri);
        if (!context) {
            return [];
        }
        return langService.provideCompletion(params, context);
    },
);

connection.onDefinition(async (params) => {
    const context: SepticContext | undefined = await contextManager.getContext(
        params.textDocument.uri,
    );
    if (!context) {
        return [];
    }
    const refsOffset = await langService.provideDefinition(params, context);
    const refs: LocationLink[] = [];
    for (const ref of refsOffset) {
        const doc = await documentProvider.getDocument(ref.targetUri);
        if (!doc) {
            continue;
        }
        refs.push({
            targetUri: ref.targetUri,
            targetRange: offsetToPositionRange(ref.targetRange, doc),
            targetSelectionRange: offsetToPositionRange(
                ref.targetSelectionRange,
                doc,
            ),
        });
    }
    return refs;
});

connection.onDeclaration(async (params) => {
    const context: SepticContext | undefined = await contextManager.getContext(
        params.textDocument.uri,
    );
    if (!context) {
        return [];
    }
    const refsOffset = await langService.provideDeclaration(params, context);
    const refs: LocationLink[] = [];
    for (const ref of refsOffset) {
        const doc = await documentProvider.getDocument(ref.targetUri);
        if (!doc) {
            continue;
        }
        refs.push({
            targetUri: ref.targetUri,
            targetRange: offsetToPositionRange(ref.targetRange, doc),
            targetSelectionRange: offsetToPositionRange(
                ref.targetSelectionRange,
                doc,
            ),
        });
    }
    return refs;
});

connection.onReferences(async (params) => {
    const context: SepticContext | undefined = await contextManager.getContext(
        params.textDocument.uri,
    );
    if (!context) {
        return [];
    }
    const refsOffset = await langService.provideReferences(params, context);
    const refs: Location[] = [];
    for (const ref of refsOffset) {
        const doc = await documentProvider.getDocument(ref.uri);
        if (!doc) {
            continue;
        }
        refs.push({
            uri: ref.uri,
            range: offsetToPositionRange(ref.range, doc),
        });
    }
    return refs;
});

connection.onRenameRequest(async (params) => {
    const context: SepticContext | undefined = await contextManager.getContext(
        params.textDocument.uri,
    );
    if (!context) {
        return undefined;
    }
    return await langService.provideRename(params, context);
});

connection.onPrepareRename((params) => {
    return langService.providePrepareRename(params);
});

connection.onHover(async (params) => {
    const context: SepticContext | undefined = await contextManager.getContext(
        params.textDocument.uri,
    );
    if (!context) {
        return undefined;
    }
    return langService.provideHover(params, context);
});

connection.onDocumentFormatting(async (params) => {
    const settings = await settingsManager.getSettings();
    if (!settings?.formatting.enabled) {
        return [];
    }
    return langService.provideFormatting(params);
});

connection.onSignatureHelp(async (params) => {
    return langService.provideSignatureHelp(params);
});

connection.onCodeAction(async (params) => {
    const context: SepticContext | undefined = await contextManager.getContext(
        params.textDocument.uri,
    );
    if (!context) {
        return undefined;
    }
    context.updateObjectParents();
    const codeActions = await langService.provideCodeAction(params);
    return codeActions;
});
// Make the text document manager listen on the connection
// for open, change and close text document events
documents.listen(connection);

// Listen on the connection
connection.listen();
