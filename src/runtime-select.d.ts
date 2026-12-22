declare module '#fx-runtime' {
  export function testProject(files: any, options?: any): Promise<any>;
  export function runProject(files: any, options?: any): Promise<any>;
  export function runExecutionChild(): void;
  export function createNodeEndpointHost(options?: any): any;
}
