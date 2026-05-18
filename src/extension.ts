// The module 'vscode' contains the VS Code extensibility API
// Import the module and reference it with the alias vscode in your code below
import * as vscode from 'vscode';

import admin from 'firebase-admin';
import * as os from 'os';
import * as path from 'path';

const fs = require('fs');
const DATABASE_EDITOR_SCHEME = 'firebase-database-editor';
const SERVICE_ACCOUNT_SECRET_PREFIX = 'firebaseServiceAccount-';

type FirebaseServiceAccount = admin.ServiceAccount & {
	project_id?: string;
	databaseURL?: string;
	database_url?: string;
};

type StoredServiceAccount = {
	Time: string;
	Creds: FirebaseServiceAccount;
};

type ServiceAccountAction = 'view' | 'rename' | 'databaseURL' | 'credentials';

type FirebaseEditorEntry = {
	ctime: number;
	mtime: number;
	data: Uint8Array;
	databasePath: string;
	serviceAccountName: string;
	credentials: FirebaseServiceAccount;
};

function getErrorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function getProjectId(credentials: FirebaseServiceAccount): string | undefined {
	return credentials.projectId ?? credentials.project_id;
}

function getDatabaseURL(credentials: FirebaseServiceAccount): string {
	const explicitDatabaseURL = credentials.databaseURL ?? credentials.database_url;

	if (explicitDatabaseURL) {
		return explicitDatabaseURL;
	}

	const projectId = getProjectId(credentials);

	if (!projectId) {
		throw new Error('Service account is missing a project id. Add databaseURL to the service account JSON or use a Firebase service account JSON with project_id.');
	}

	return `https://${projectId}-default-rtdb.firebaseio.com`;
}

function getStoredDatabaseURL(credentials: FirebaseServiceAccount): string | undefined {
	return credentials.databaseURL ?? credentials.database_url;
}

function initializeFirebaseAdmin(credentials: FirebaseServiceAccount, appName = `firebase-database-editor-${Date.now()}-${Math.random()}`) {
	const app = admin.initializeApp({
		credential: admin.credential.cert(credentials),
		databaseURL: getDatabaseURL(credentials),
	}, appName);
	return app;
}

async function getServiceAccountName(context: vscode.ExtensionContext): Promise<string> {
	const keys = await context.secrets.keys();
	const serviceAccountNames = keys
		.filter(key => key.startsWith(SERVICE_ACCOUNT_SECRET_PREFIX))
		.map(key => key.replace(SERVICE_ACCOUNT_SECRET_PREFIX, ''));

	const name = await vscode.window.showInputBox({
		placeHolder: 'Enter a name for this service account',
	});

	if (!name || name.trim() === '' || serviceAccountNames.includes(name.trim())) {
		vscode.window.showErrorMessage('Invalid or duplicate service account name.');
		return getServiceAccountName(context);
	}

	return name.trim();
}

/**
 * @description Read and Parse a JSON file and return the contents as an object
 * 
 * @param filePath 
 * @returns
 */
function parseJSONFile(filePath: string): Promise<FirebaseServiceAccount> {
	return new Promise((resolve, reject) => {
		fs.readFile(filePath, 'utf8', (err: any, data: string) => {
			if (err) {
				reject(err);
				return;
			}
			try {
				const Creds = JSON.parse(data);
				resolve(Creds);
			} catch (parseErr) {
				reject(parseErr);
			}
		});
	});
}

/**
 * @description Take a file path (full or partial) and return a full file path (i.e. C:\\ E:\\)
 * 
 * @param filePath 
 */
function parseJSONPath(filePath: string): Promise<string> {
	return new Promise((resolve, reject) => {
		let normalizedPath = filePath.trim();

		if (!normalizedPath) {
			reject(new Error('File path cannot be empty.'));
			return;
		}

		if (
			(normalizedPath.startsWith('"') && normalizedPath.endsWith('"')) ||
			(normalizedPath.startsWith("'") && normalizedPath.endsWith("'"))
		) {
			normalizedPath = normalizedPath.slice(1, -1).trim();
		}

		if (normalizedPath.startsWith('file://')) {
			normalizedPath = vscode.Uri.parse(normalizedPath).fsPath;
		}

		if (normalizedPath === '~' || normalizedPath.startsWith(`~${path.sep}`) || normalizedPath.startsWith('~/') || normalizedPath.startsWith('~\\')) {
			normalizedPath = path.join(os.homedir(), normalizedPath.slice(1));
		}

		const isAbsolutePath =
			path.isAbsolute(normalizedPath) ||
			path.win32.isAbsolute(normalizedPath) ||
			path.posix.isAbsolute(normalizedPath);

		if (!isAbsolutePath) {
			const workspaceFolder = vscode.workspace.workspaceFolders?.[0];

			if (!workspaceFolder) {
				reject(new Error('Relative paths require an open workspace.'));
				return;
			}

			normalizedPath = path.resolve(workspaceFolder.uri.fsPath, normalizedPath);
		}

		if (path.extname(normalizedPath).toLowerCase() !== '.json') {
			reject(new Error('File path must point to a JSON file.'));
			return;
		}

		resolve(path.normalize(normalizedPath));
	});
}

/**
 * @description Add a service account to the extension's secret storage
 * 
 */
async function addServiceAccount(context: vscode.ExtensionContext, Creds: FirebaseServiceAccount): Promise<void> {
	try {
		const databaseURL = await getOptionalDatabaseURL(Creds.databaseURL ?? Creds.database_url);

		if (databaseURL === undefined) {
			return;
		}

		const serviceAccount = {
			...Creds,
			...(databaseURL ? { databaseURL } : {})
		};
		const App = initializeFirebaseAdmin(serviceAccount);
		const newName = await getServiceAccountName(context);

		await context.secrets.store(`${SERVICE_ACCOUNT_SECRET_PREFIX}${newName}`, JSON.stringify({
			Time: new Date().toISOString(),
			Creds: serviceAccount
		}));

		vscode.window.showInformationMessage(`Service account credentials stored with name: ${newName}`);
		await App.delete();
	} catch (parseErr) {
		vscode.window.showErrorMessage(`Error parsing JSON: ${getErrorMessage(parseErr)}`);
	}
}

async function getOptionalDatabaseURL(currentDatabaseURL?: string): Promise<string | undefined> {
	const databaseURL = await vscode.window.showInputBox({
		placeHolder: 'Optional Realtime Database URL, for example https://project-id-default-rtdb.firebaseio.com',
		prompt: 'Leave blank to infer the default database URL from the service account project id.',
		value: currentDatabaseURL ?? '',
		validateInput: value => {
			if (!value.trim()) {
				return undefined;
			}

			try {
				const parsedUrl = new URL(value.trim());

				if (parsedUrl.protocol !== 'https:' && parsedUrl.protocol !== 'http:') {
					return 'Database URL must start with https:// or http://.';
				}
			} catch {
				return 'Enter a valid database URL or leave this blank.';
			}

			return undefined;
		}
	});

	return databaseURL?.trim();
}

function normalizeDatabasePath(databasePath: string): string {
	const trimmedPath = databasePath.trim();

	if (!trimmedPath || trimmedPath === '/') {
		return '/';
	}

	return `/${trimmedPath.replace(/^\/+|\/+$/g, '')}`;
}

class FirebaseJsonFileSystemProvider implements vscode.FileSystemProvider {
	private readonly onDidChangeFileEmitter = new vscode.EventEmitter<vscode.FileChangeEvent[]>();
	readonly onDidChangeFile = this.onDidChangeFileEmitter.event;
	private readonly entries = new Map<string, FirebaseEditorEntry>();

	createEditorUri(serviceAccountName: string, databasePath: string, credentials: FirebaseServiceAccount, value: unknown): vscode.Uri {
		const now = Date.now();
		const json = JSON.stringify(value ?? null, null, 2);
		const uri = vscode.Uri.from({
			scheme: DATABASE_EDITOR_SCHEME,
			path: `/${encodeURIComponent(serviceAccountName)}-${now}.json`
		});

		this.entries.set(uri.toString(), {
			ctime: now,
			mtime: now,
			data: Buffer.from(json, 'utf8'),
			databasePath,
			serviceAccountName,
			credentials
		});

		this.onDidChangeFileEmitter.fire([{ type: vscode.FileChangeType.Created, uri }]);
		return uri;
	}

	watch(): vscode.Disposable {
		return new vscode.Disposable(() => undefined);
	}

	stat(uri: vscode.Uri): vscode.FileStat {
		const entry = this.getEntry(uri);

		return {
			type: vscode.FileType.File,
			ctime: entry.ctime,
			mtime: entry.mtime,
			size: entry.data.byteLength
		};
	}

	readDirectory(): [string, vscode.FileType][] {
		return [];
	}

	createDirectory(): void {
		throw vscode.FileSystemError.NoPermissions('Firebase editor documents do not support directories.');
	}

	readFile(uri: vscode.Uri): Uint8Array {
		return this.getEntry(uri).data;
	}

	async writeFile(uri: vscode.Uri, content: Uint8Array): Promise<void> {
		const entry = this.getEntry(uri);
		const text = Buffer.from(content).toString('utf8');
		let parsedContent: unknown;

		try {
			parsedContent = JSON.parse(text);
		} catch (error) {
			throw vscode.FileSystemError.Unavailable(`Cannot save invalid JSON: ${getErrorMessage(error)}`);
		}

		const app = initializeFirebaseAdmin(entry.credentials);

		try {
			await admin.database(app).ref(entry.databasePath).set(parsedContent);
			entry.data = content;
			entry.mtime = Date.now();
			this.onDidChangeFileEmitter.fire([{ type: vscode.FileChangeType.Changed, uri }]);
			vscode.window.showInformationMessage(`Saved ${entry.databasePath} to ${entry.serviceAccountName}.`);
		} finally {
			await app.delete();
		}
	}

	delete(uri: vscode.Uri): void {
		this.entries.delete(uri.toString());
		this.onDidChangeFileEmitter.fire([{ type: vscode.FileChangeType.Deleted, uri }]);
	}

	rename(): void {
		throw vscode.FileSystemError.NoPermissions('Firebase editor documents cannot be renamed.');
	}

	private getEntry(uri: vscode.Uri): FirebaseEditorEntry {
		const entry = this.entries.get(uri.toString());

		if (!entry) {
			throw vscode.FileSystemError.FileNotFound(uri);
		}

		return entry;
	}
}

async function getStoredServiceAccounts(context: vscode.ExtensionContext): Promise<string[]> {
	const keys = await context.secrets.keys();

	return keys
		.filter(key => key.startsWith(SERVICE_ACCOUNT_SECRET_PREFIX))
		.map(key => key.replace(SERVICE_ACCOUNT_SECRET_PREFIX, ''))
		.sort((a, b) => a.localeCompare(b));
}

async function getStoredServiceAccount(context: vscode.ExtensionContext, name: string): Promise<FirebaseServiceAccount> {
	const storedSecret = await context.secrets.get(`${SERVICE_ACCOUNT_SECRET_PREFIX}${name}`);

	if (!storedSecret) {
		throw new Error(`Service account "${name}" was not found.`);
	}

	const storedServiceAccount = JSON.parse(storedSecret) as StoredServiceAccount;

	if (!storedServiceAccount.Creds) {
		throw new Error(`Service account "${name}" is missing credentials.`);
	}

	return storedServiceAccount.Creds;
}

async function storeServiceAccount(context: vscode.ExtensionContext, name: string, credentials: FirebaseServiceAccount): Promise<void> {
	await context.secrets.store(`${SERVICE_ACCOUNT_SECRET_PREFIX}${name}`, JSON.stringify({
		Time: new Date().toISOString(),
		Creds: credentials
	}));
}

async function selectServiceAccount(context: vscode.ExtensionContext): Promise<string | undefined> {
	const serviceAccountNames = await getStoredServiceAccounts(context);

	if (serviceAccountNames.length === 0) {
		vscode.window.showErrorMessage('No service accounts have been added yet.');
		return undefined;
	}

	return vscode.window.showQuickPick(serviceAccountNames, {
		placeHolder: 'Select a service account'
	});
}

async function getReplacementServiceAccountCredentials(): Promise<FirebaseServiceAccount | undefined> {
	const selection = await vscode.window.showQuickPick([
		'Select JSON File',
		'Enter Path to JSON',
	], {
		placeHolder: 'How would you like to replace the service account credentials?'
	});

	if (!selection) {
		return undefined;
	}

	if (selection === 'Select JSON File') {
		const fileUri = await vscode.window.showOpenDialog({
			canSelectMany: false,
			filters: {
				'JSON Files': ['json'],
				'All Files': ['*']
			}
		});

		if (!fileUri?.[0]) {
			return undefined;
		}

		return parseJSONFile(fileUri[0].fsPath);
	}

	const input = await vscode.window.showInputBox({
		placeHolder: 'Enter the path to your service account JSON file',
	});

	if (!input) {
		return undefined;
	}

	const filePath = await parseJSONPath(input);
	return parseJSONFile(filePath);
}

async function validateServiceAccount(credentials: FirebaseServiceAccount): Promise<void> {
	const app = initializeFirebaseAdmin(credentials);
	await app.delete();
}

async function removeServiceAccount(context: vscode.ExtensionContext): Promise<void> {
	const serviceAccountName = await selectServiceAccount(context);

	if (!serviceAccountName) {
		return;
	}

	const confirmation = await vscode.window.showWarningMessage(
		`Remove service account "${serviceAccountName}"?`,
		{ modal: true },
		'Remove'
	);

	if (confirmation !== 'Remove') {
		return;
	}

	await context.secrets.delete(`${SERVICE_ACCOUNT_SECRET_PREFIX}${serviceAccountName}`);
	vscode.window.showInformationMessage(`Removed service account "${serviceAccountName}".`);
}

async function listAndEditServiceAccounts(context: vscode.ExtensionContext): Promise<void> {
	const serviceAccountName = await selectServiceAccount(context);

	if (!serviceAccountName) {
		return;
	}

	const action = await vscode.window.showQuickPick([
		{
			label: 'View Details',
			description: 'Show name and database URL',
			action: 'view' satisfies ServiceAccountAction
		},
		{
			label: 'Rename',
			description: 'Change the stored service account name',
			action: 'rename' satisfies ServiceAccountAction
		},
		{
			label: 'Edit Database URL',
			description: 'Change or clear the Realtime Database URL',
			action: 'databaseURL' satisfies ServiceAccountAction
		},
		{
			label: 'Replace Credentials',
			description: 'Replace the stored service account JSON',
			action: 'credentials' satisfies ServiceAccountAction
		}
	], {
		placeHolder: `Manage ${serviceAccountName}`
	});

	if (!action) {
		return;
	}

	const credentials = await getStoredServiceAccount(context, serviceAccountName);

	if (action.action === 'view') {
		const explicitDatabaseURL = getStoredDatabaseURL(credentials);
		const displayedDatabaseURL = explicitDatabaseURL ?? `${getDatabaseURL(credentials)} (inferred)`;

		vscode.window.showInformationMessage(
			`Name: ${serviceAccountName}\nDatabase URL: ${displayedDatabaseURL}`,
			{ modal: true }
		);
		return;
	}

	if (action.action === 'rename') {
		const serviceAccountNames = await getStoredServiceAccounts(context);
		const newName = await vscode.window.showInputBox({
			placeHolder: 'Enter a new name for this service account',
			value: serviceAccountName,
			validateInput: value => {
				const trimmedName = value.trim();

				if (!trimmedName) {
					return 'Service account name cannot be empty.';
				}

				if (trimmedName !== serviceAccountName && serviceAccountNames.includes(trimmedName)) {
					return 'A service account with this name already exists.';
				}

				return undefined;
			}
		});

		if (newName === undefined) {
			return;
		}

		const trimmedName = newName.trim();

		if (trimmedName === serviceAccountName) {
			return;
		}

		await storeServiceAccount(context, trimmedName, credentials);
		await context.secrets.delete(`${SERVICE_ACCOUNT_SECRET_PREFIX}${serviceAccountName}`);
		vscode.window.showInformationMessage(`Renamed service account "${serviceAccountName}" to "${trimmedName}".`);
		return;
	}

	if (action.action === 'databaseURL') {
		const databaseURL = await getOptionalDatabaseURL(getStoredDatabaseURL(credentials));

		if (databaseURL === undefined) {
			return;
		}

		const updatedCredentials = { ...credentials };
		delete updatedCredentials.database_url;

		if (databaseURL) {
			updatedCredentials.databaseURL = databaseURL;
		} else {
			delete updatedCredentials.databaseURL;
		}

		await validateServiceAccount(updatedCredentials);
		await storeServiceAccount(context, serviceAccountName, updatedCredentials);
		vscode.window.showInformationMessage(`Updated database URL for "${serviceAccountName}".`);
		return;
	}

	const replacementCredentials = await getReplacementServiceAccountCredentials();

	if (!replacementCredentials) {
		return;
	}

	const existingDatabaseURL = getStoredDatabaseURL(credentials);
	const replacementDatabaseURL = getStoredDatabaseURL(replacementCredentials) ?? existingDatabaseURL;
	const updatedCredentials = {
		...replacementCredentials,
		...(replacementDatabaseURL ? { databaseURL: replacementDatabaseURL } : {})
	};

	await validateServiceAccount(updatedCredentials);
	await storeServiceAccount(context, serviceAccountName, updatedCredentials);
	vscode.window.showInformationMessage(`Replaced credentials for "${serviceAccountName}".`);
}

async function openFirebaseJsonEditor(
	context: vscode.ExtensionContext,
	editorFileSystemProvider: FirebaseJsonFileSystemProvider
): Promise<void> {
	const serviceAccountName = await selectServiceAccount(context);

	if (!serviceAccountName) {
		return;
	}

	const databasePathInput = await vscode.window.showInputBox({
		placeHolder: 'Enter a Realtime Database path',
		value: '/'
	});

	if (databasePathInput === undefined) {
		return;
	}

	const databasePath = normalizeDatabasePath(databasePathInput);
	const credentials = await getStoredServiceAccount(context, serviceAccountName);
	const app = initializeFirebaseAdmin(credentials);

	try {
		const snapshot = await admin.database(app).ref(databasePath).once('value');
		const uri = editorFileSystemProvider.createEditorUri(serviceAccountName, databasePath, credentials, snapshot.val());
		const document = await vscode.workspace.openTextDocument(uri);
		await vscode.window.showTextDocument(document);
	} finally {
		await app.delete();
	}
}

// This method is called when your extension is activated
// Your extension is activated the very first time the command is executed
export function activate(context: vscode.ExtensionContext) {
	// Use the console to output diagnostic information (console.log) and errors (console.error)
	// This line of code will only be executed once when your extension is activated
	console.log('Congratulations, your extension "firebase-database-editor" is now active!');

	// The command has been defined in the package.json file
	// Now provide the implementation of the command with registerCommand
	// The commandId parameter must match the command field in package.json
	const editorFileSystemProvider = new FirebaseJsonFileSystemProvider();
	const editorFileSystemRegistration = vscode.workspace.registerFileSystemProvider(
		DATABASE_EDITOR_SCHEME,
		editorFileSystemProvider,
		{ isCaseSensitive: true }
	);

	const openEditorDisposable = vscode.commands.registerCommand('firebase-database-editor.openEditor', async () => {
		try {
			await openFirebaseJsonEditor(context, editorFileSystemProvider);
		} catch (error) {
			vscode.window.showErrorMessage(`Error opening Firebase editor: ${getErrorMessage(error)}`);
		}
	});

	const serviceAccountAddDisposable = vscode.commands.registerCommand('firebase-database-editor.serviceAccountAdd', () => {
		vscode.window.showQuickPick([
			'Select JSON File',
			'Enter Path to JSON',
		], {
			placeHolder: 'How would you like to add the service account credentials?',
		}).then(selection => {
			if (selection === 'Select JSON File') {
				vscode.window.showOpenDialog({
					canSelectMany: false,
					filters: {
						'JSON Files': ['json'],
						'All Files': ['*']
					}
				}).then(fileUri => {
					if (fileUri && fileUri[0]) {
						const filePath = fileUri[0].fsPath;
						parseJSONFile(filePath).then((Creds) => {
							addServiceAccount(context, Creds);
						}).catch(err => {
							vscode.window.showErrorMessage(`Error reading JSON file: ${err.message}`);
						});
					}
				});
			} else if (selection === 'Enter Path to JSON') {
				vscode.window.showInputBox({
					placeHolder: 'Enter the path to your service account JSON file',
				}).then(input => {
					if (input) {
						parseJSONPath(input).then((filePath) => {
							parseJSONFile(filePath).then((Creds) => {
								addServiceAccount(context, Creds);
							}).catch(err => {
								vscode.window.showErrorMessage(`Error reading JSON file: ${err.message}`);
							});
						}).catch(err => {
							vscode.window.showErrorMessage(`Error parsing file path: ${err.message}`);
						});
					}
				});
			}
		});
	});

	const serviceAccountRemoveDisposable = vscode.commands.registerCommand('firebase-database-editor.serviceAccountRemove', async () => {
		try {
			await removeServiceAccount(context);
		} catch (error) {
			vscode.window.showErrorMessage(`Error removing service account: ${getErrorMessage(error)}`);
		}
	});

	const serviceAccountListDisposable = vscode.commands.registerCommand('firebase-database-editor.serviceAccountList', async () => {
		try {
			await listAndEditServiceAccounts(context);
		} catch (error) {
			vscode.window.showErrorMessage(`Error listing service accounts: ${getErrorMessage(error)}`);
		}
	});

	context.subscriptions.push(
		editorFileSystemRegistration,
		openEditorDisposable,
		serviceAccountAddDisposable,
		serviceAccountRemoveDisposable,
		serviceAccountListDisposable
	);
}

// This method is called when your extension is deactivated
export function deactivate() { }
