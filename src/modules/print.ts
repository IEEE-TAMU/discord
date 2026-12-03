import type { Attachment } from 'discord.js';
import {
	ChatInputCommandInteraction,
	Client,
	EmbedBuilder,
	Events,
	GuildMember,
	Interaction,
	MessageFlags,
	PermissionFlagsBits,
	SlashCommandBuilder,
} from 'discord.js';
import { DiscordModule } from './index';

const MODULE_NAME = 'print';
const DEFAULT_COOLDOWN_SECONDS = 5;
const DEFAULT_MAX_FILE_MB = 10;
const DEFAULT_RELOAD_ANIMATION_URL = 'https://lounge.ieeetamu.org/print-reload.gif';
const COMMAND_NAMES = new Set([
	'print',
	'print-status',
	'print-continue',
	'print-cancel',
]);
const SUPPORTED_TYPES = new Set([
	'application/pdf',
	'image/png',
	'image/jpeg',
	'text/plain',
]);
const DUPLEX_MODES = new Set(['long-edge', 'short-edge']);

const commandBuilders = [
	new SlashCommandBuilder()
		.setName('print')
		.setDescription('Print a PDF or image on the IEEE lounge printer')
		.addAttachmentOption((option) =>
			option
				.setName('file')
				.setDescription('PDF, PNG, JPEG, or plain-text file')
				.setRequired(true),
		)
		.addIntegerOption((option) =>
			option
				.setName('copies')
				.setDescription('Number of copies (default 1)')
				.setMinValue(1)
				.setMaxValue(20)
				.setRequired(false),
		)
		.addStringOption((option) =>
			option
				.setName('pages')
				.setDescription('Page range, for example 1-3,5')
				.setMaxLength(64)
				.setRequired(false),
		)
		.addStringOption((option) =>
			option
				.setName('duplex')
				.setDescription('Manual whole-stack duplex mode')
				.setRequired(false)
				.addChoices(
					{ name: 'Off (single-sided)', value: 'none' },
					{ name: 'Long edge (book)', value: 'long-edge' },
					{ name: 'Short edge (tablet)', value: 'short-edge' },
				),
		),
	new SlashCommandBuilder()
		.setName('print-status')
		.setDescription('Show the lounge printer status and queued jobs'),
	new SlashCommandBuilder()
		.setName('print-continue')
		.setDescription('Continue a virtual duplex job after reloading the stack')
		.addStringOption((option) =>
			option
				.setName('job')
				.setDescription('Duplex job ID from /print-status')
				.setMaxLength(128)
				.setRequired(true),
		),
	new SlashCommandBuilder()
		.setName('print-cancel')
		.setDescription('Cancel a queued print job')
		.addStringOption((option) =>
			option
				.setName('job')
				.setDescription('Job ID from /print-status')
				.setMaxLength(128)
				.setRequired(true),
		),
];

type PrintJob = {
	id?: string | null;
	kind?: 'cups' | 'duplex';
	title?: string | null;
	filename?: string | null;
	owner?: string | null;
	size?: string | null;
	state?: string | null;
	phase?: 'front' | 'back' | null;
	binding?: 'long-edge' | 'short-edge' | null;
	pageCount?: number | null;
	sheetCount?: number | null;
	canContinue?: boolean;
	instructions?: string | null;
	animation?: string | null;
	actions?: Array<{ action: string; label: string }>;
	frontJobId?: string | null;
	backJobId?: string | null;
	error?: string | null;
};

type PrinterInfo = {
	name?: string;
	state?: string;
	message?: string;
};

type DuplexMode = {
	id: 'long-edge' | 'short-edge';
	label: string;
};

type DuplexCapabilities = {
	supported?: boolean;
	maxPages?: number;
	copies?: number;
	animation?: string;
	modes?: DuplexMode[];
};

type PrintStatus = {
	ok: boolean;
	kind?: 'cups' | 'duplex' | 'single';
	printer?: string | PrinterInfo;
	jobs?: PrintJob[];
	jobId?: string | null;
	filename?: string;
	copies?: number;
	pages?: string | null;
	pageCount?: number;
	sheetCount?: number;
	duplex?: DuplexCapabilities | null;
	duplexJob?: boolean;
	state?: string | null;
	phase?: 'front' | 'back' | null;
	canContinue?: boolean;
	instructions?: string | null;
	animation?: string | null;
	error?: string;
};

let agentUrl: string;
let agentToken: string | undefined;
let guildId: string | undefined;
let allowedRoleIds = new Set<string>();
let allowedChannelIds = new Set<string>();
let cooldownSeconds = DEFAULT_COOLDOWN_SECONDS;
let maxFileBytes = DEFAULT_MAX_FILE_MB * 1024 * 1024;
let reloadAnimationUrl = DEFAULT_RELOAD_ANIMATION_URL;

const lastCommandAt = new Map<string, number>();

function parseIdSet(raw: string | undefined): Set<string> {
	return new Set(
		(raw ?? '')
			.split(',')
			.map((id) => id.trim())
			.filter(Boolean),
	);
}

async function callAgent<T>(path: string, init?: RequestInit): Promise<T> {
	const headers: Record<string, string> = {
		accept: 'application/json',
	};
	if (agentToken) {
		headers.authorization = `Bearer ${agentToken}`;
	}
	if (!init?.body || typeof init.body === 'string') {
		headers['content-type'] = 'application/json';
	}

	const response = await fetch(`${agentUrl}${path}`, {
		...init,
		headers: {
			...headers,
			...(init?.headers as Record<string, string> | undefined),
		},
		signal: AbortSignal.timeout(60_000),
	});
	const payload = (await response.json().catch(() => ({}))) as T & { error?: string };

	if (!response.ok) {
		throw new Error(payload.error || `print agent returned HTTP ${response.status}`);
	}

	return payload;
}

function isSupportedAttachment(attachment: Attachment): boolean {
	const type = attachment.contentType?.split(';', 1)[0]?.trim().toLowerCase();
	if (type && SUPPORTED_TYPES.has(type)) {
		return true;
	}
	return /\.(?:pdf|png|jpe?g|txt)$/i.test(attachment.name);
}

function isPdfAttachment(attachment: Attachment): boolean {
	const type = attachment.contentType?.split(';', 1)[0]?.trim().toLowerCase();
	return type === 'application/pdf' || /\.pdf$/i.test(attachment.name);
}

function formatBytes(bytes: number): string {
	if (bytes >= 1024 * 1024) {
		return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
	}
	return `${Math.max(1, Math.ceil(bytes / 1024))} KB`;
}

function buildPrintResult(result: PrintStatus, attachmentName: string): EmbedBuilder {
	const embed = new EmbedBuilder().setColor(0x1f8b4c).setTitle('Print job queued');
	const printer = typeof result.printer === 'string'
		? result.printer
		: result.printer?.name ?? 'the lounge printer';
	const lines = [
		`Queued **${result.filename ?? attachmentName}** on **${printer}**.`,
	];
	if (result.kind === 'duplex') {
		lines.push(
			`Virtual duplex: **${result.state ?? 'printing-front'}**`,
			`Pages: ${result.pageCount ?? '?'} • Sheets: ${result.sheetCount ?? '?'}`,
			'Front sides are printing as one stack. When the reload prompt appears, run `/print-status`, reload the whole stack, then `/print-continue`.',
		);
	}
	else if (result.kind === 'single') {
		lines.push('One page — printed single-sided; no reload needed.');
	}
	if (result.jobId) {
		lines.push(`Job: \`${result.jobId}\``);
	}
	if (typeof result.copies === 'number' && result.kind !== 'duplex') {
		lines.push(`Copies: ${result.copies}`);
	}
	if (result.pages) {
		lines.push(`Pages: ${result.pages}`);
	}
	embed.setDescription(lines.join('\n').slice(0, 4096));
	return embed;
}

function buildStatus(status: PrintStatus): EmbedBuilder {
	const embed = new EmbedBuilder().setColor(0x1f8b4c).setTitle('IEEE lounge printer');
	const printer = typeof status.printer === 'object' ? status.printer : undefined;
	const state = printer?.state ?? 'unknown';
	const lines = [`State: **${state}**`];
	if (printer?.name) {
		lines.push(`Queue: \`${printer.name}\``);
	}
	if (printer?.message) {
		const message = printer.message.replace(/```/g, '\'\'\'').slice(0, 1000);
		lines.push('```', message, '```');
	}
	embed.addFields({ name: 'Printer', value: lines.join('\n').slice(0, 1024) });

	const jobs = status.jobs ?? [];
	const duplexJobs = jobs.filter((job) => job.kind === 'duplex');
	const regularJobs = jobs.filter((job) => job.kind !== 'duplex');
	const waiting = duplexJobs.find((job) => job.canContinue);

	if (duplexJobs.length > 0) {
		const jobLines = duplexJobs.slice(0, 5).map((job) => {
			const title = job.title ?? job.filename ?? 'duplex job';
			const jobState = job.state ?? 'unknown';
			const pages = typeof job.pageCount === 'number' ? `${job.pageCount} pages` : 'unknown pages';
			const sheets = typeof job.sheetCount === 'number' ? `${job.sheetCount} sheets` : 'unknown sheets';
			return `**${title}** — ${jobState}\n\`${job.id ?? 'unknown'}\` • ${pages} • ${sheets}`;
		});
		embed.addFields({ name: 'Virtual duplex', value: jobLines.join('\n\n').slice(0, 1024) });
	}

	if (waiting) {
		embed.setColor(0xf59e0b);
		embed.addFields({
			name: 'Reload the whole stack',
			value: [
				waiting.instructions ?? 'Take the whole stack, flip it as one unit, and reload it.',
				`When ready: \`/print-continue job:${waiting.id ?? '<job>'}\``,
			].join('\n').slice(0, 1024),
		});
		if (reloadAnimationUrl) {
			embed.setImage(reloadAnimationUrl);
		}
	}

	if (regularJobs.length === 0 && duplexJobs.length === 0) {
		embed.addFields({ name: 'Queue', value: 'No queued jobs.' });
	}
	else if (regularJobs.length > 0) {
		const list = regularJobs.slice(0, 15).map((job, index) => {
			const owner = job.owner ? ` — ${job.owner}` : '';
			return `${index + 1}. \`${job.id ?? 'unknown'}\`${owner}`;
		});
		embed.addFields({ name: 'Queue', value: list.join('\n').slice(0, 1024) });
	}

	return embed;
}

function checkAccess(interaction: ChatInputCommandInteraction): string | null {
	if (allowedChannelIds.size > 0 && !allowedChannelIds.has(interaction.channelId)) {
		return 'Print commands are not enabled in this channel.';
	}

	const member = interaction.member instanceof GuildMember ? interaction.member : null;
	if (!member) {
		return 'Print commands can only be used in the server.';
	}

	if (allowedRoleIds.size > 0) {
		const allowed = member.roles.cache.some((role) => allowedRoleIds.has(role.id));
		return allowed ? null : 'You need an officer role to use the printer.';
	}

	return member.permissions.has(PermissionFlagsBits.ManageGuild)
		? null
		: 'You need the Manage Server permission to use the printer.';
}

function checkCooldown(interaction: ChatInputCommandInteraction): number {
	if (cooldownSeconds <= 0) {
		return 0;
	}

	const key = interaction.user.id;
	const now = Date.now();
	const last = lastCommandAt.get(key) ?? 0;
	const remaining = Math.ceil((last + cooldownSeconds * 1000 - now) / 1000);

	if (remaining > 0) {
		return remaining;
	}

	lastCommandAt.set(key, now);
	return 0;
}

async function runCommand(interaction: ChatInputCommandInteraction): Promise<EmbedBuilder> {
	switch (interaction.commandName) {
	case 'print': {
		const attachment = interaction.options.getAttachment('file', true);
		if (attachment.size > maxFileBytes) {
			throw new Error(
				`That file is too large (${formatBytes(attachment.size)}); the limit is ${formatBytes(maxFileBytes)}.`,
			);
		}
		if (!isSupportedAttachment(attachment)) {
			throw new Error('Only PDF, PNG, JPEG, and plain-text files are supported.');
		}

		const response = await fetch(attachment.url, {
			signal: AbortSignal.timeout(30_000),
		});
		if (!response.ok) {
			throw new Error(`Could not download the attachment (HTTP ${response.status}).`);
		}

		const contentLength = Number(response.headers.get('content-length') ?? '0');
		if (contentLength > maxFileBytes) {
			throw new Error(`That file is too large; the limit is ${formatBytes(maxFileBytes)}.`);
		}

		const bytes = new Uint8Array(await response.arrayBuffer());
		if (bytes.byteLength > maxFileBytes) {
			throw new Error(`That file is too large; the limit is ${formatBytes(maxFileBytes)}.`);
		}

		const copies = interaction.options.getInteger('copies') ?? 1;
		const pages = interaction.options.getString('pages')?.trim();
		const duplexValue = interaction.options.getString('duplex')?.trim();
		const duplex = duplexValue && duplexValue !== 'none' ? duplexValue : null;
		if (duplex && !DUPLEX_MODES.has(duplex)) {
			throw new Error('Unknown duplex mode.');
		}
		if (duplex && copies !== 1) {
			throw new Error('Virtual duplex requires copies to be 1.');
		}
		if (duplex && !isPdfAttachment(attachment)) {
			throw new Error('Virtual duplex currently requires a PDF file.');
		}
		const params = new URLSearchParams({
			filename: attachment.name,
			copies: String(copies),
		});
		if (pages) {
			params.set('pages', pages);
		}
		if (duplex) {
			params.set('duplex', duplex);
		}

		const result = await callAgent<PrintStatus>(`/print?${params.toString()}`, {
			method: 'POST',
			headers: {
				'content-type': attachment.contentType || 'application/octet-stream',
			},
			body: bytes,
		});
		return buildPrintResult(result, attachment.name);
	}
	case 'print-status':
		return buildStatus(await callAgent<PrintStatus>('/status'));
	case 'print-continue': {
		const job = interaction.options.getString('job', true).trim();
		if (!job) {
			throw new Error('A duplex job ID is required.');
		}
		const result = await callAgent<PrintStatus>('/duplex/continue', {
			method: 'POST',
			body: JSON.stringify({ jobId: job }),
		});
		return buildStatus(await callAgent<PrintStatus>('/status')).setDescription(
			`Continued duplex job \`${result.jobId ?? job}\` — printing back sides.`,
		);
	}
	case 'print-cancel': {
		const job = interaction.options.getString('job', true).trim();
		if (!job) {
			throw new Error('A job ID is required.');
		}
		const result = await callAgent<PrintStatus>('/cancel', {
			method: 'POST',
			body: JSON.stringify({ jobId: job }),
		});
		return new EmbedBuilder()
			.setColor(0x1f8b4c)
			.setTitle('Print job cancelled')
			.setDescription(`Cancelled job \`${result.jobId ?? job}\`.`);
	}
	default:
		throw new Error(`Unsupported command: ${interaction.commandName}`);
	}
}

export const printModule: DiscordModule = {
	name: MODULE_NAME,
	commands: commandBuilders.map((command) => command.toJSON()),
	start(client: Client) {
		const url = process.env.PRINT_AGENT_URL;
		if (!url) {
			return {
				enabled: false,
				missingRequirements: ['PRINT_AGENT_URL'],
			};
		}

		agentUrl = url.replace(/\/+$/, '');
		agentToken = process.env.PRINT_AGENT_TOKEN?.trim() || undefined;
		reloadAnimationUrl = process.env.PRINT_RELOAD_ANIMATION_URL?.trim()
			|| DEFAULT_RELOAD_ANIMATION_URL;
		guildId = process.env.GUILD_ID;
		allowedRoleIds = parseIdSet(process.env.PRINT_ALLOWED_ROLE_IDS);
		allowedChannelIds = parseIdSet(process.env.PRINT_ALLOWED_CHANNEL_IDS);

		const configuredCooldown = Number(process.env.PRINT_COOLDOWN_SECONDS ?? DEFAULT_COOLDOWN_SECONDS);
		cooldownSeconds = Number.isFinite(configuredCooldown) && configuredCooldown >= 0
			? configuredCooldown
			: DEFAULT_COOLDOWN_SECONDS;

		const configuredMaxMb = Number(process.env.PRINT_MAX_FILE_MB ?? DEFAULT_MAX_FILE_MB);
		maxFileBytes = Number.isFinite(configuredMaxMb) && configuredMaxMb > 0
			? Math.floor(configuredMaxMb * 1024 * 1024)
			: DEFAULT_MAX_FILE_MB * 1024 * 1024;

		const onInteraction = async (interaction: Interaction) => {
			if (!interaction.isChatInputCommand()) {
				return;
			}
			if (!COMMAND_NAMES.has(interaction.commandName)) {
				return;
			}
			if (guildId && interaction.guildId !== guildId) {
				return;
			}

			const denial = checkAccess(interaction);
			if (denial) {
				await interaction.reply({ content: denial, flags: MessageFlags.Ephemeral });
				return;
			}

			const cooldown = checkCooldown(interaction);
			if (cooldown > 0) {
				await interaction.reply({
					content: `Slow down a bit — try again in ${cooldown}s.`,
					flags: MessageFlags.Ephemeral,
				});
				return;
			}

			await interaction.deferReply({ flags: MessageFlags.Ephemeral });
			try {
				const embed = await runCommand(interaction);
				await interaction.editReply({ embeds: [embed] });
			}
			catch (error) {
				console.error(`${MODULE_NAME}: ${interaction.commandName} failed:`, error);
				const message = error instanceof Error ? error.message : 'Unknown error';
				await interaction.editReply({
					content: `Could not complete that request: ${message}`,
				});
			}
		};

		client.on(Events.InteractionCreate, onInteraction);

		this.stop = () => {
			client.removeListener(Events.InteractionCreate, onInteraction);
			lastCommandAt.clear();
		};

		return { enabled: true };
	},
};
