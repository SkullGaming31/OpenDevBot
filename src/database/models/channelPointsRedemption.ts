import { createSqliteModel } from '../sqliteModel';

export interface IChannelPointsRedemptionGrant {
	redemptionId: string;
	userId: string;
	rewardTitle: string;
	amount: number;
	createdAt: Date;
}

const ChannelPointsRedemptionGrant = createSqliteModel<IChannelPointsRedemptionGrant>(
	'channelPointsRedemptionGrants',
	{
		timestamps: true,
		unique: [['redemptionId']],
	},
);

export default ChannelPointsRedemptionGrant;
