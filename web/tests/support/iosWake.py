"""Runs on the Mac: has the iOS app in a simulator take pushes it may run for.

  xcrun python3 iosWake.py <pid> < pushes

iOS runs an app for a push with `content-available`; `simctl push` never does.
Started with the app on the screen, this attaches a debugger and leaves a timer
in the app, whose main thread then calls the app's delegate as iOS would, once
for each line of JSON on standard input. It answers each with what the app told
iOS: 0 new data, 1 none, 2 failed. The app is suspended about 30 seconds after
it left the screen, so its pushes have to come before.

A line `{"device-token": "<base64>"}` gives the app a push token instead, as
Apple does; on GitHub's Macs none came. Its answer is `token`.
"""

import os
import signal
import subprocess
import sys
import tempfile
import time

sys.path.append(subprocess.run(['xcrun', 'lldb', '-P'], capture_output=True, text=True).stdout.strip())
import lldb  # noqa: E402

debugger = lldb.SBDebugger.Create()
debugger.SetAsync(True)
error = lldb.SBError()
target = debugger.CreateTarget('')
process = target.AttachToProcessWithID(debugger.GetListener(), int(sys.argv[1]), error)
if error.Fail():
    sys.exit(f'could not attach: {error}')


def reach(state):
    until = time.time() + 30
    event = lldb.SBEvent()
    while process.GetState() != state:
        if time.time() > until:
            sys.exit('the debugger does not answer')
        debugger.GetListener().WaitForEvent(1, event)


reach(lldb.eStateStopped)
folder = tempfile.mkdtemp()
push, answer = os.path.join(folder, 'push.json'), os.path.join(folder, 'answer')
# Left in the app once, while it is on the screen: a call for each push would
# have to stop the app, and iOS suspending it meanwhile would end the call.
options = lldb.SBExpressionOptions()
options.SetLanguage(lldb.eLanguageTypeObjC_plus_plus)
value = process.GetThreadAtIndex(0).GetFrameAtIndex(0).EvaluateExpression(
    f'''
    __block unsigned long held = 0;
    (void)[(Class)NSClassFromString(@"NSTimer") scheduledTimerWithTimeInterval:0.2 repeats:YES block:^(id timer) {{
        id app = (id)[(Class)NSClassFromString(@"UIApplication") sharedApplication];
        if ((long)[app applicationState] == 0) {{
            unsigned long last = held;
            held = (unsigned long)[app beginBackgroundTaskWithName:@"pushes" expirationHandler:nil];
            if (last) (void)[app endBackgroundTask:last];
        }}
        id data = (id)[(Class)NSClassFromString(@"NSData") dataWithContentsOfFile:@"{push}"];
        if (!data) return;
        (void)[(id)[(Class)NSClassFromString(@"NSFileManager") defaultManager] removeItemAtPath:@"{push}" error:nil];
        id info = (id)[(Class)NSClassFromString(@"NSJSONSerialization") JSONObjectWithData:data options:0 error:nil];
        id given = (id)[info objectForKey:@"device-token"];
        if (given) {{
            id token = (id)[(id)[(Class)NSClassFromString(@"NSData") alloc] initWithBase64EncodedString:given options:0];
            (void)[(id)[app delegate] application:app didRegisterForRemoteNotificationsWithDeviceToken:token];
            (void)[@"token" writeToFile:@"{answer}" atomically:YES encoding:4 error:nil];
            return;
        }}
        (void)[(id)[app delegate] application:app didReceiveRemoteNotification:info
            fetchCompletionHandler:^(unsigned long result) {{
                (void)[(id)[(id)[(Class)NSClassFromString(@"NSNumber") numberWithUnsignedLong:result] stringValue]
                    writeToFile:@"{answer}" atomically:YES encoding:4 error:nil];
                // iOS leaves an app that answered no more time than it asked for.
                if (held) (void)[app endBackgroundTask:held];
                held = 0;
            }}];
    }}];
    ''',
    options,
)
if value.GetError().Fail() and value.GetError().GetError() != 0x1001:
    sys.exit(str(value.GetError()))
signals = process.GetUnixSignals()
signals.SetShouldStop(signal.SIGSTOP, False)
signals.SetShouldSuppress(signal.SIGSTOP, True)
process.Continue()
reach(lldb.eStateRunning)
print('ready', flush=True)
for line in iter(sys.stdin.readline, ''):
    with open(f'{push}.new', 'w') as file:
        file.write(line)
    os.rename(f'{push}.new', push)
    until = time.time() + 30
    while not os.path.exists(answer) and time.time() < until:
        time.sleep(0.1)
    if not os.path.exists(answer):
        sys.exit(f'the app did not answer (state {process.GetState()})')
    with open(answer) as file:
        print(file.read(), flush=True)
    os.remove(answer)
process.Detach()
