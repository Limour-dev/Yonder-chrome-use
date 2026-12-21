// Reuse the same local syntax in help and errors. Never interpolate user values.
const control = '[--role ROLE] [--name NAME [--exact]]';
export const syntax = {
  status: '', doctor: '', tabs: '',
  open: 'URL [--active] [--wait [--timeout 15s]]',
  activate: '--tab ID',
  snapshot: '--tab ID [-i] [--scope SELECTOR]',
  find: `--tab ID (--text TEXT [--context N] | ${control})`,
  read: '--tab ID [--frames [--limit N] | --limit N | --cursor TOKEN]',
  diff: '--tab ID',
  wait: `--tab ID (--ready | --text TEXT [--gone] | --url-path PATH | --stable 500ms | ${control}) [--timeout 15s]`,
  batch: '(snapshot|find|read|diff|wait) --tabs ID,ID,… [查询参数] [--timeout 15s]',
  fill: '--tab ID REF TEXT', select: '--tab ID REF OPTION',
  click: '--tab ID REF', check: '--tab ID REF', uncheck: '--tab ID REF', hover: '--tab ID REF',
  press: '--tab ID REF (Enter|Escape|ArrowUp|ArrowDown)',
  scroll: '--tab ID (up|down|--ref REF)',
  screenshot: '--tab ID FILE.png|FILE.jpg', run: '--tab ID FILE [--timeout 15s]',
  back: '--tab ID', reload: '--tab ID', close: '--tab ID',
};

export const help = [
  '用法：ycu 命令 [参数] [--json]，ycu help 或 ycu --help 查看帮助。',
  ...Object.entries(syntax).map(([action, args]) => `  ycu ${action} ${args}`.trimEnd()),
  '查控件至少指定 --role 或 --name。REF 使用该页最新快照或控件查找返回的完整引用。',
  '连接或版本异常时运行 ycu doctor。',
].join('\n');

export function usageError(action, reason) {
  const hint = Object.hasOwn(syntax, action) ? `用法：ycu ${action} ${syntax[action]}`.trimEnd() : '运行 ycu help 查看用法。';
  return { message: `${reason} ${hint}` };
}
