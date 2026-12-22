import { createHash, timingSafeEqual } from 'node:crypto';
import {
	Client,
	EmbedBuilder,
	type Message,
	type SendableChannels,
	type TextBasedChannel,
} from 'discord.js';
import type { Express, Request } from 'express';
import { DiscordModule } from './index';

const MODULE_NAME = 'officerStatus';
const FOOTER_TEXT = 'ieee-tamu officer status';
const DEFAULT_STALE_SECONDS = 90;
const STALE_CHECK_INTERVAL_MS = 15000;
const MAX_DEVICE_ID_LENGTH = 64;
const MESSAGE_SEARCH_LIMIT = 50;

type DeviceStatus = {
	deviceId: string;
	greenActive: boolean;
	lastSeen: number;
};

type OfficerStatusPayload = {
	deviceId?: unknown;
	greenActive?: unknown;
};

function constantTimeEqual(a: string, b: string): boolean {
	const first = createHash('sha256').update(a).digest();
	const second = createHash('sha256').update(b).digest();
	return timingSafeEqual(first, second);
}

function isAuthorized(req: Request, apiKey: string): boolean {
	if (!apiKey) {
		return true;
	}

	const header = req.get('authorization') ?? '';
	const token = header.startsWith('Bearer ') ? header.slice('Bearer '.length) : '';
	return constantTimeEqual(token, apiKey);
}

function parsePayload(body: OfficerStatusPayload): DeviceStatus | string {
	if (typeof body.deviceId !== 'string' || body.deviceId.trim().length === 0) {
		return 'deviceId must be a non-empty string';
	}

	if (body.deviceId.length > MAX_DEVICE_ID_LENGTH) {
		return `deviceId must be at most ${MAX_DEVICE_ID_LENGTH} characters`;
	}

	return {
		deviceId: body.deviceId.trim(),
		greenActive: body.greenActive === true,
		lastSeen: Date.now(),
	};
}

function buildEmbed(
	devices: DeviceStatus[],
	staleSeconds: number,
): EmbedBuilder {
	const now = Date.now();
	const healthy = devices.filter((device) => now - device.lastSeen <= staleSeconds * 1000);
	const describe = (device: DeviceStatus) => ({
		name: device.deviceId,
		value: device.greenActive ? '🟢 Light on' : '🔴 Light off',
		inline: true,
	});

	const anyActive = healthy.some((device) => device.greenActive);
	const allOffline = healthy.length === 0;

	const title = allOffline
		? '⚪ Lounge sensor offline'
		: anyActive
			? '🟢 Officer present'
			: '🔴 Lounge empty';

	const description = allOffline
		? `No update from the lounge sensor in the last ${staleSeconds} seconds.`
		: anyActive
			? 'The lounge light is on.'
			: 'The lounge light is off.';

	const embed = new EmbedBuilder()
		.setTitle(title)
		.setDescription(description)
		.setColor(allOffline ? 0x95a5a6 : anyActive ? 0x2ecc71 : 0xe74c3c)
		.setFooter({ text: FOOTER_TEXT });

	// A single sensor produces a clean title/description only. Extra fields are
	// only useful when multiple sensors are online; stale devices are ignored.
	if (healthy.length > 1) {
		embed.addFields(healthy.map(describe));
	}

	return embed;
}

function isSendableTextChannel(channel: unknown): channel is SendableChannels & TextBasedChannel {
	return Boolean(
		channel
		&& typeof channel === 'object'
		&& 'isTextBased' in channel
		&& typeof (channel as TextBasedChannel).isTextBased === 'function'
		&& (channel as TextBasedChannel).isTextBased()
		&& 'isSendable' in channel
		&& typeof (channel as SendableChannels).isSendable === 'function'
		&& (channel as SendableChannels).isSendable()
		&& 'messages' in channel,
	);
}

let stopModule: (() => void) | null = null;

export const officerStatusModule: DiscordModule = {
	name: MODULE_NAME,
	start(client: Client, app: Express) {
		const channelId = process.env.OFFICER_STATUS_CHANNEL_ID?.trim();
		const alertChannelId = process.env.OFFICER_STATUS_ALERT_CHANNEL_ID?.trim();
		const apiKey = process.env.OFFICER_STATUS_API_KEY ?? '';
		const staleSeconds = Math.max(
			15,
			Number(process.env.OFFICER_STATUS_STALE_SECONDS) || DEFAULT_STALE_SECONDS,
		);

		if (!channelId) {
			return {
				enabled: false,
				missingRequirements: ['OFFICER_STATUS_CHANNEL_ID'],
			};
		}

		const devices = new Map<string, DeviceStatus>();
		const startedAt = Date.now();
		const alertedDevices = new Set<string>();
		let startupAlerted = false;
		let alertCheckInFlight = false;
		let statusMessage: Message | null = null;
		let statusChannel: (SendableChannels & TextBasedChannel) | null = null;
		let alertChannel: (SendableChannels & TextBasedChannel) | null = null;
		let stopped = false;
		let updateInFlight = false;
		let renderPending = false;

		async function resolveChannel() {
			if (statusChannel) {
				return statusChannel;
			}

			const channel = await client.channels.fetch(channelId as string);
			if (!isSendableTextChannel(channel)) {
				throw new Error(`channel ${channelId} is not a sendable text channel`);
			}

			statusChannel = channel;
			return channel;
		}

		async function findExistingMessage(channel: SendableChannels & TextBasedChannel) {
			const messages = await channel.messages.fetch({ limit: MESSAGE_SEARCH_LIMIT });
			return messages.find(
				(message) =>
					message.author.id === client.user?.id
					&& message.embeds.some((embed) => embed.footer?.text === FOOTER_TEXT),
			) ?? null;
		}

		async function resolveAlertChannel() {
			if (!alertChannelId) {
				return null;
			}
			if (alertChannel) {
				return alertChannel;
			}

			const channel = await client.channels.fetch(alertChannelId);
			if (!isSendableTextChannel(channel)) {
				throw new Error(`alert channel ${alertChannelId} is not a sendable text channel`);
			}

			alertChannel = channel;
			return channel;
		}

		function offlineAlertEmbed(deviceId?: string) {
			const description = deviceId
				? `No heartbeat from \`${deviceId}\` for at least ${staleSeconds} seconds. <#${channelId}> now shows the sensor offline.`
				: `No heartbeat from the lounge sensor for at least ${staleSeconds} seconds. <#${channelId}> shows the sensor offline.`;
			return new EmbedBuilder()
				.setTitle('⚠️ Lounge presence sensor offline')
				.setDescription(description)
				.setColor(0xe67e22);
		}

		function onlineAlertEmbed(deviceId?: string) {
			const description = deviceId
				? `\`${deviceId}\` is reporting again.`
				: 'The lounge presence sensor is reporting again.';
			return new EmbedBuilder()
				.setTitle('✅ Lounge presence sensor back online')
				.setDescription(description)
				.setColor(0x2ecc71);
		}

		async function sendAlert(embed: EmbedBuilder): Promise<boolean> {
			try {
				const channel = await resolveAlertChannel();
				if (!channel) {
					return false;
				}
				await channel.send({ embeds: [embed] });
				return true;
			}
			catch (error) {
				alertChannel = null;
				console.error(`${MODULE_NAME}: failed to send alert:`, error);
				return false;
			}
		}

		async function checkAlerts() {
			if (!alertChannelId || alertCheckInFlight) {
				return;
			}

			alertCheckInFlight = true;
			try {
				const now = Date.now();
				for (const device of devices.values()) {
					const stale = now - device.lastSeen > staleSeconds * 1000;
					if (stale && !alertedDevices.has(device.deviceId)) {
						if (await sendAlert(offlineAlertEmbed(device.deviceId))) {
							alertedDevices.add(device.deviceId);
						}
					}
					else if (!stale && alertedDevices.has(device.deviceId)) {
						if (await sendAlert(onlineAlertEmbed(device.deviceId))) {
							alertedDevices.delete(device.deviceId);
						}
					}
				}

				if (devices.size === 0) {
					if (!startupAlerted && now - startedAt > staleSeconds * 1000) {
						if (await sendAlert(offlineAlertEmbed())) {
							startupAlerted = true;
						}
					}
				}
				else if (startupAlerted) {
					if (await sendAlert(onlineAlertEmbed())) {
						startupAlerted = false;
					}
				}
			}
			finally {
				alertCheckInFlight = false;
			}
		}

		async function renderStatus(options: { allowCreate?: boolean } = {}) {
			if (stopped) {
				return;
			}

			if (updateInFlight) {
				renderPending = true;
				return;
			}

			updateInFlight = true;
			try {
				const channel = await resolveChannel();

				if (!statusMessage) {
					statusMessage = await findExistingMessage(channel);
				}

				const embed = buildEmbed([...devices.values()], staleSeconds);

				if (statusMessage) {
					try {
						statusMessage = await statusMessage.edit({ embeds: [embed] });
						return;
					}
					catch (error) {
						console.warn(`${MODULE_NAME}: could not edit status message, recreating:`, error);
						statusMessage = null;
					}
				}

				// On startup with no devices yet, update an existing message to
				// offline but do not create one in an empty channel.
				if (options.allowCreate === false) {
					return;
				}

				statusMessage = await channel.send({ embeds: [embed] });
				console.log(`${MODULE_NAME}: created status message ${statusMessage.id} in ${channelId}`);
			}
			catch (error) {
				if (statusChannel) {
					statusChannel = null;
				}
				console.error(`${MODULE_NAME}: failed to update status message:`, error);
			}
			finally {
				updateInFlight = false;
				if (renderPending) {
					renderPending = false;
					void renderStatus();
				}
			}
		}

		app.post('/officer-status', async (req, res) => {
			if (!isAuthorized(req, apiKey)) {
				return res.status(401).json({ success: false, message: 'invalid API key' });
			}

			const parsed = parsePayload((req.body ?? {}) as OfficerStatusPayload);
			if (typeof parsed === 'string') {
				return res.status(400).json({ success: false, message: parsed });
			}

			devices.set(parsed.deviceId, parsed);
			console.log(
				`${MODULE_NAME}: ${parsed.deviceId} -> ${parsed.greenActive ? 'PRESENT' : 'EMPTY'}`,
			);

			void renderStatus();
			void checkAlerts();

			return res.json({
				success: true,
				deviceId: parsed.deviceId,
				status: parsed.greenActive ? 'PRESENT' : 'EMPTY',
				updatedAt: new Date(parsed.lastSeen).toISOString(),
			});
		});

		app.get('/officer-status', (req, res) => {
			if (!isAuthorized(req, apiKey)) {
				return res.status(401).json({ success: false, message: 'invalid API key' });
			}

			const now = Date.now();
			return res.json({
				success: true,
				staleSeconds,
				devices: [...devices.values()].map((device) => ({
					...device,
					stale: now - device.lastSeen > staleSeconds * 1000,
				})),
			});
		});

		const staleTimer = setInterval(() => {
			if (devices.size > 0) {
				void renderStatus();
			}
			void checkAlerts();
		}, STALE_CHECK_INTERVAL_MS);
		staleTimer.unref?.();

		// Device state is in memory only. If the bot restarted while devices
		// were quiet, flip the existing embed to offline instead of leaving a
		// stale "Officer present" from before the restart.
		void renderStatus({ allowCreate: false });

		stopModule = () => {
			stopped = true;
			clearInterval(staleTimer);
		};

		return { enabled: true };
	},
	stop() {
		stopModule?.();
		stopModule = null;
	},
};
