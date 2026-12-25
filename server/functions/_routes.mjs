// 接口路由表（静态导入，便于打包器把所有处理器打进同一个函数）
import health from '../api/health.js';
import sync from '../api/sync.js';
import keys from '../api/keys.js';
import keysRotate from '../api/keys/rotate.js';
import register from '../api/auth/register.js';
import login from '../api/auth/login.js';
import me from '../api/auth/me.js';
import bootstrap from '../api/auth/bootstrap.js';
import resetRequest from '../api/auth/reset-request.js';
import resetConfirm from '../api/auth/reset-confirm.js';
import accountDelete from '../api/account/delete.js';
import cronTrash from '../api/cron/trash.js';

export default {
  '/api/health': health,
  '/api/sync': sync,
  '/api/keys': keys,
  '/api/keys/rotate': keysRotate,
  '/api/auth/register': register,
  '/api/auth/login': login,
  '/api/auth/me': me,
  '/api/auth/bootstrap': bootstrap,
  '/api/auth/reset-request': resetRequest,
  '/api/auth/reset-confirm': resetConfirm,
  '/api/account/delete': accountDelete,
  '/api/cron/trash': cronTrash
};
