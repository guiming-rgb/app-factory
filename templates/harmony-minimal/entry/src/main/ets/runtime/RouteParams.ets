import { router } from '@kit.ArkUI'

/** 读路由参数。没有参数时返回空表 */
export function routeParams(): Record<string, Object> {
  const params = router.getParams()
  return params === undefined || params === null ? {} : params as Record<string, Object>
}

export function routeParam(name: string): string {
  const value: Object | undefined = routeParams()[name]
  return value === undefined || value === null ? '' : String(value)
}
