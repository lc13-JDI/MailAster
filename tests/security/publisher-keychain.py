"""macOS-only test of the standalone publisher, using a disposable private keychain."""
import concurrent.futures
import os
from pathlib import Path
import secrets
import subprocess
import tempfile

ROOT = Path(__file__).resolve().parents[2]
SECURITY = '/usr/bin/security'

def run(*args, expect=0, **kwargs):
    result = subprocess.run(args, capture_output=True, stdin=subprocess.DEVNULL, timeout=30, **kwargs)
    if expect is not None and result.returncode != expect:
        raise RuntimeError(f'{Path(args[0]).name} failed ({result.returncode}): {result.stderr.decode()}')
    return result

def compile_probe(out, source, identifier):
    source_file = out.with_suffix('.fixture.m')
    source_file.write_text(source)
    run('/usr/bin/clang','-fobjc-arc','-framework','Foundation','-framework','Security','-framework','LocalAuthentication',
        '-I',str(ROOT/'native'),str(source_file),'-o',str(out))
    run('/usr/bin/codesign','--force','--sign','-','--options','runtime','-i',identifier,str(out))

INCLUDE = '#define main production_main\n#include "publisher.m"\n#undef main\n'

with tempfile.TemporaryDirectory(prefix='临时文件_发布者签名_',dir=ROOT) as scratch:
    temp = Path(scratch)
    kc = temp/'fixture-publisher.keychain'
    password = secrets.token_urlsafe(32)
    before = run(SECURITY,'list-keychains','-d','user').stdout
    try:
        run(SECURITY,'create-keychain','-p',password,str(kc))
        run(SECURITY,'unlock-keychain','-p',password,str(kc))
        assert run(SECURITY,'list-keychains','-d','user').stdout == before
        owner = temp/'publisher'
        compile_probe(owner,INCLUDE + '''
int main(int argc, const char *argv[]) { @autoreleasepool {
    // This branch is compiled solely into the isolated owner probe.
    if (argc == 4 && !strcmp(argv[2], "check-synthetic-key")) {
        SecKeychainRef kc = NULL; SecKeyRef key = NULL;
        if (SecKeychainSetUserInteractionAllowed(false) || SecKeychainOpen(argv[1], &kc) ||
            lookupKey(kc,&key) != errSecSuccess) return 2;
        NSData *expected = [NSData dataWithContentsOfFile:[NSString stringWithUTF8String:argv[3]]];
        NSData *sample = [@"isolated owner check" dataUsingEncoding:NSUTF8StringEncoding];
        CFDataRef signature = SecKeyCreateSignature(key,kSecKeyAlgorithmECDSASignatureMessageX962SHA256,(__bridge CFDataRef)sample,NULL);
        CFDataRef privateBytes = SecKeyCopyExternalRepresentation(key,NULL);
        return [publicPEM(key) isEqualToData:expected] && signature && !privateBytes ? 0 : 1;
    }
    return runPublisher(argc-1, argv+1, [NSString stringWithUTF8String:argv[1]]);
} }
''','org.example.mailaster.publisher-owner')
        other = temp/'other'
        compile_probe(other,INCLUDE + '''
int main(int argc, const char *argv[]) { @autoreleasepool {
    Boolean ui = true; SecKeychainRef kc = NULL; SecKeyRef k = NULL;
    if (SecKeychainSetUserInteractionAllowed(false) || SecKeychainGetUserInteractionAllowed(&ui) || ui ||
        SecKeychainOpen(argv[1],&kc)) return 2;
    if (lookupKey(kc,&k) != errSecSuccess) return 0;
    CFDataRef sig = SecKeyCreateSignature(k,kSecKeyAlgorithmECDSASignatureMessageX962SHA256,(__bridge CFDataRef)[@"sample" dataUsingEncoding:NSUTF8StringEncoding],NULL);
    CFDataRef raw = SecKeyCopyExternalRepresentation(k, NULL);
    return (sig || raw) ? 1 : 0;
} }
''','org.example.mailaster.publisher-foreign')
        workers = [temp/f'worker-{n}.cjs' for n in range(2)]
        for n,path in enumerate(workers): path.write_bytes(f'// synthetic worker {n}\n'.encode())
        def enroll(n):
            return run(str(owner),str(kc),'enroll',str(workers[n]),str(temp/f'out-{n}.pem'),str(temp/f'out-{n}.sig'),expect=None)
        with concurrent.futures.ThreadPoolExecutor() as pool:
            outcomes = list(pool.map(enroll, range(2)))
        winners = [n for n,r in enumerate(outcomes) if r.returncode == 0]
        assert len(winners) == 1, [r.stderr.decode() for r in outcomes]
        win = winners[0]; lose = 1-win
        pem, sig = temp/f'out-{win}.pem', temp/f'out-{win}.sig'
        assert not (temp/f'out-{lose}.pem').exists() and not (temp/f'out-{lose}.sig').exists()
        run('/usr/bin/openssl','dgst','-sha256','-verify',str(pem),'-signature',str(sig),str(workers[win]))
        assert run('/usr/bin/openssl','dgst','-sha256','-verify',str(pem),'-signature',str(sig),str(workers[lose]),expect=None).returncode != 0
        assert enroll(lose).returncode != 0
        run(str(owner),str(kc),'check-synthetic-key',str(pem))
        run(str(other),str(kc))
        fail = run(str(owner),str(kc),'sign',str(workers[lose]),str(temp/'silent.pem'),str(temp/'silent.sig'),expect=1)
        assert b'foreground terminal' in fail.stderr and not (temp/'silent.sig').exists()
        print('PASS concurrent enrollment once; exact worker signature; same owner and public key after restart; private export, second enrollment, foreign access and unattended sign refused.')
    finally:
        if kc.exists(): run(SECURITY,'delete-keychain',str(kc))
        assert run(SECURITY,'list-keychains','-d','user').stdout == before
assert not temp.exists()
