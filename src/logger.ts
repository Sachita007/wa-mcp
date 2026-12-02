import pino from 'pino'

/**
 * App logger. Always writes to STDERR (fd 2) so that stdout stays clean for the MCP stdio transport.
 * Level via WA_MCP_LOG_LEVEL (default "info"). Baileys gets a child logger at "warn" unless WA_MCP_BAILEYS_LOG is set.
 */
export const logger = pino(
	{ level: process.env.WA_MCP_LOG_LEVEL || 'info', base: undefined, timestamp: pino.stdTimeFunctions.isoTime },
	pino.destination(2)
)

export const baileysLogger = logger.child({ mod: 'baileys' }, { level: process.env.WA_MCP_BAILEYS_LOG || 'warn' })

export function childLogger(mod: string) {
	return logger.child({ mod })
}
