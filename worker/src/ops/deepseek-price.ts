// 02 §3.5、外部依赖实测 §3 的冻结价表。单位为百分之一微元/token。
export const PRICE_VERSION = 'deepseek-flash-2026-11-26'
const priceTables: ReadonlyMap<string, Record<PricePeriod, readonly [bigint, bigint, bigint]>> = new Map([
  [PRICE_VERSION, { peak: [200n, 4n, 800n], offPeak: [100n, 2n, 400n] }],
])

export type PricePeriod = 'peak' | 'offPeak'

const calendars = new Map([
  // 国办发明电〔2025〕7号
  [2026, {
    holidays: [[101, 103], [215, 223], [404, 406], [501, 505], [619, 621], [925, 927], [1001, 1007]],
  }],
  // 国办发明电〔2026〕10号
  [2027, {
    holidays: [[101, 103], [205, 213], [403, 405], [501, 505], [609, 609], [915, 915], [1001, 1007]],
  }],
])

/** 输入是已换到北京时间的日期，使用 UTC getter 以免受部署时区影响。 */
export function pricePeriodAt(beijingTime: Date): PricePeriod | null {
  const weekday = beijingTime.getUTCDay()
  if (weekday === 0 || weekday === 6) return 'offPeak'
  const hour = beijingTime.getUTCHours()
  if (!(hour >= 9 && hour < 12 || hour >= 14 && hour < 18)) return 'offPeak'

  const calendar = calendars.get(beijingTime.getUTCFullYear())
  if (!calendar) return null
  const date = (beijingTime.getUTCMonth() + 1) * 100 + beijingTime.getUTCDate()
  if (calendar.holidays.some(([start, end]) => date >= start && date <= end)) return 'offPeak'
  return 'peak'
}

/** 微元账本只接受安全整数，分项相加后向上取整。 */
export function costMicroCny(
  version: string, period: PricePeriod, uncached: number, cached: number, output: number,
): number | null {
  const prices = priceTables.get(version)?.[period]
  if (!prices) return null
  const [missPrice, hitPrice, outputPrice] = prices
  const total = (BigInt(uncached) * missPrice + BigInt(cached) * hitPrice + BigInt(output) * outputPrice + 99n) / 100n
  return total <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(total) : null
}
