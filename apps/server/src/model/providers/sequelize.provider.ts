import { Sequelize } from 'sequelize-typescript';
import { installSequelizeReadOnlyGuard } from '@/common/read-only/install';

// The Sequelize instance, with the runtime read-only guard's hook installed
// (common/read-only/, READ_ONLY_GUARD; it acts only while a GET handler's
// write policy is active, third review T3).
export const sequelizeProvider = {
  provide: 'SEQUELIZE',
  useFactory: (sequelize: Sequelize) =>
    installSequelizeReadOnlyGuard(sequelize),
  inject: [Sequelize],
};
