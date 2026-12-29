import { createSqliteModel } from '../sqliteModel';

export interface IDashboardMonitorSettings {
	bitsThreshold: number;
	totalMax: number;
	perEventMax: Record<string, number>;
	perEventVisible: Record<string, boolean>;
}

export interface IDashboardSettings {
	_id?: string;
	monitor?: IDashboardMonitorSettings;
	economy?: {
		currencyName: string;
	};
	revision?: number;
	quickButtons?: Array<{ id: string; name: string; message: string }>;
	createdAt?: Date;
	updatedAt?: Date;
}

export default createSqliteModel<IDashboardSettings>('DashboardSettings', { timestamps: true });
