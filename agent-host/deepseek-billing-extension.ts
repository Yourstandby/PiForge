/**
 * DeepSeek 时段折扣计费：message_end 时按消息时间（北京时间）给 usage.cost 套官方时段折扣并返回替换消息。
 * pi 在扩展之后才持久化，磁盘记录、会话统计与各费用汇总都自动取到折后价。
 */
import { applyDeepseekTimeDiscount } from "../lib/deepseek-cny-pricing.ts";
import type { ExtensionAPI, ExtensionFactory, InlineExtension } from "./sdk-adapter.ts";

export function createDeepseekBillingFactory(): ExtensionFactory {
  return (pi: ExtensionAPI) => {
    pi.on("message_end", (event) => {
      const adjusted = applyDeepseekTimeDiscount(event.message as never);
      return adjusted ? { message: adjusted as unknown as typeof event.message } : undefined;
    });
  };
}

export function deepseekBillingInlineExtension(): InlineExtension {
  return { name: "deepseek-billing", factory: createDeepseekBillingFactory() };
}
