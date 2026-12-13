type PublicCorrections = typeof import("../src/corrections/index.ts");
type AssertFalse<T extends false> = T;

const projectMintIsPrivate: AssertFalse<"attestProject" extends keyof PublicCorrections ? true : false> = false;
const sessionMintIsPrivate: AssertFalse<"attestSession" extends keyof PublicCorrections ? true : false> = false;
const runtimeMintIsPrivate: AssertFalse<"attestRuntimeContext" extends keyof PublicCorrections ? true : false> = false;

void projectMintIsPrivate;
void sessionMintIsPrivate;
void runtimeMintIsPrivate;
