import {describe,expect,test} from "bun:test"
import {resolve} from "node:path"
import {resolveDesktopDataRoot} from "../src/data-root.ts"

describe("desktop data-root isolation",()=>{
  test("distinct configured roots stay distinct and derive independently",()=>{
    const base={packaged:true,defaultUserData:"/home/test/.config/Lyapunov",productRoot:"/opt/lyapunov",mode:"formal" as const}
    const a=resolveDesktopDataRoot({...base,configured:"/tmp/lyapunov-a"})
    const b=resolveDesktopDataRoot({...base,configured:"/tmp/lyapunov-b"})
    expect(a).toBe(resolve("/tmp/lyapunov-a"))
    expect(b).toBe(resolve("/tmp/lyapunov-b"))
    expect(a).not.toBe(b)
    expect(`${a}/runtime`).not.toBe(`${b}/runtime`)
  })
  test("blank configuration never falls back to current working directory",()=>{
    expect(resolveDesktopDataRoot({configured:"   ",packaged:true,defaultUserData:"/home/test/.config/Lyapunov",productRoot:"/opt/lyapunov",mode:"formal"})).toBe(resolve("/home/test/.config/Lyapunov"))
    expect(resolveDesktopDataRoot({configured:null,packaged:false,defaultUserData:"/home/test/.config/Lyapunov",productRoot:"/opt/lyapunov",mode:"developer"})).toBe(resolve("/opt/lyapunov/.runtime/desktop/developer"))
  })
  test("explicit and development roots do not access the system profile",()=>{
    const root=(packaged:boolean,configured?:string)=>resolveDesktopDataRoot({
      packaged,configured,productRoot:resolve("product"),mode:"formal",
      get defaultUserData():string{throw Error("No roaming profile")},
    })
    expect(root(true,resolve("isolated"))).toBe(resolve("isolated"))
    expect(root(false)).toBe(resolve("product/.runtime/desktop/formal"))
  })
})
