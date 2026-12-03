import DashboardSettings from '../database/models/dashboardSettings';
import { getSqliteDatabase } from '../database/sqliteConnection';

export const DEFAULT_ECONOMY_CURRENCY_NAME = 'points';
const ECONOMY_SETTINGS_ID = 'dashboard-economy';

export async function getEconomyCurrencyName(): Promise<string> {
	try {
		getSqliteDatabase();
	} catch (error) {
		if (error instanceof Error && error.message === 'SQLite database is not connected') {
			return DEFAULT_ECONOMY_CURRENCY_NAME;
		}
		throw error;
	}

	const settings = await DashboardSettings.findById(ECONOMY_SETTINGS_ID).lean();
	const currencyName = settings?.economy?.currencyName;
	return typeof currencyName === 'string' && currencyName.trim()
		? currencyName.trim()
		: DEFAULT_ECONOMY_CURRENCY_NAME;
}

export async function saveEconomyCurrencyName(currencyName: string): Promise<string> {
	const normalizedName = currencyName.trim();
	const document = new DashboardSettings({
		_id: ECONOMY_SETTINGS_ID,
		economy: { currencyName: normalizedName },
	});
	await document.save();
	return normalizedName;
}
