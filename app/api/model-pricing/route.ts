import { NextResponse } from "../../../lib/next-server-shim.ts";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { loadModelCurrencies } from "../../../lib/model-currency-server.ts";

export const dynamic = "force-dynamic";

/**
 * 模型计价币种表：{"provider/modelId": "USD" | "CNY"}
 *
 * pi 的 usage.cost.* 是纯数字，币种只存在于模型定义的 cost.currency 里。
 * 前端需要它来决定「人民币桶是否还要乘汇率」，否则按人民币报价的自定义
 * provider 会被重复换算。两个来源都要读：
 *   1. models.json        —— 用户自定义 provider 的显式配置
 *   2. models-store.json  —— pi 从上游同步的模型目录（内置 provider）
 * 没有声明 currency 的模型不出现在结果里，前端按 USD 兜底。
 */
export async function GET() {
  return NextResponse.json({ currencies: loadModelCurrencies(getAgentDir()) });
}
