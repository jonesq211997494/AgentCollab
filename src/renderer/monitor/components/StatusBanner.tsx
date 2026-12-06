import { useStatus } from "../lib/hooks";
import { ImportBanner } from "./Setup";

/** 页面顶部的采集状态提示：增量导入进度、采集出错 */
export function StatusBanner() {
  const { data: st } = useStatus();
  return st ? <ImportBanner st={st} /> : null;
}
