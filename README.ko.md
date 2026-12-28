# lever

어느 MCP 클라이언트에서나 쓰는 Code Mode 입니다. 모델이 JavaScript 한 덩어리를 쓰면 lever 가 셸·파일·검색·MCP 도우미 함수와 함께 실행하고, 코드가 돌려준 값만 모델에게 보냅니다.

Claude Code 2.1.330(`claude -p`, 백그라운드 세션), Codex(`codex exec`), Grok Build 1.0.92(`grok -p`)에서 시험했습니다. stdio 로 MCP 서버를 띄우는 다른 클라이언트도 같은 규약을 쓰지만 아직 시험하지 않았습니다. 다른 패키지에 기대지 않으며 Node 20.11 이상이 필요합니다.

[English README](README.md)

## 왜 필요한가

에이전트가 쓰는 토큰의 대부분은 한 번 읽고 버리는 도구 출력입니다. 한 줄을 찾으려고 파일 전체를 읽고, 실패 하나를 찾으려고 테스트 기록 전체를 읽고, 이름마다 검색을 한 번씩 합니다. 단계마다 모델이 한 번 더 답해야 하는 것도 비용입니다. lever 를 쓰면 모델이 단계를 코드로 씁니다. 반복·거르기·세기는 Node 가 하고, 모델은 답만 읽습니다.

아래는 측정 중 실제로 나온 호출입니다. Claude Haiku 에게 가장 긴 소스 파일 세 개를 물었더니 `run` 을 한 번 불렀습니다.

```js
const files = await glob('src/**/*.mjs');
const counts = [];
for (const f of files) {
  const text = await read(f);
  counts.push({ f, n: text.split('\n').length });
}
counts.sort((a, b) => b.n - a.n);
return counts.slice(0, 3).map(c => `${c.f}: ${c.n}`).join('\n');
```

lever 는 파일 15개(126.6 KB)를 읽고 73바이트를 돌려보냈습니다.

```
src/helpers/mcp.mjs: 390
src/helpers/search.mjs: 361
src/session.mjs: 318
---
1 glob, 15 read · read 126.6 KB, returned 73 B · 180 ms
```

## 측정

### 실제 Claude Code 에서

`npm run stress` 는 파일 82개짜리 프로젝트를 만들어 놓고 Claude Code 에 여러 단계가 필요한 과제 11개를 줍니다. 테스트가 통과할 때까지 버그 고치기, 함수를 옮기고 import 전부 고치기, 함수 시그니처와 호출부 전부 바꾸기, 테스트를 깨뜨린 커밋 찾기, 파일 15개를 차례로 따라가기 같은 일입니다. 과제마다 세 방식으로 돌립니다. 기본 도구(Glob, Grep, Read, Edit, Write, Bash)만 쓰는 방식, 기본 도구와 lever 를 함께 두는 방식(보통 설치), lever 의 `run` 만 쓰는 방식입니다. 실행마다 프로젝트의 새 사본에서 일하고, 결과가 맞는지는 채점기가 판정합니다. 각 줄은 3회의 중앙값입니다.

모델 호출은 모델과 한 번 주고받는 것을 말합니다. Claude Code 가 내놓는 턴 수는 도구 호출 수에 1을 더한 값이라, 기본 도구가 한 번에 여러 호출을 보내는 것이 드러나지 않습니다. 그래서 여기서는 쓰지 않습니다. 이 측정은 2026-11-24 에 Claude Code 2.1.330 으로 했고, 사용자의 설정과 hook 은 뺐습니다.

Claude Haiku, 99회, 결과 모두 정답:

| 과제 11개 합계 | 정답 | 모델 호출 | 도구 호출 | 입력 토큰 | 출력 토큰 | 비용(USD) | 시간(초) |
| :- | :-: | -: | -: | -: | -: | -: | -: |
| 기본 도구만 | 33/33 | 56 | 74 | 1,328,725 | 20,811 | 0.0508 | 113.0 |
| 기본 도구 + lever | 33/33 | 37 (−34%) | 28 (−62%) | 904,163 (−32%) | 12,802 (−38%) | 0.0391 (−23%) | 73.7 (−35%) |
| lever 만 | 33/33 | 33 (−41%) | 22 (−70%) | 657,964 (−50%) | 11,523 (−45%) | 0.0354 (−30%) | 67.4 (−40%) |

Claude Opus, 99회, 결과 모두 정답:

| 과제 11개 합계 | 정답 | 모델 호출 | 도구 호출 | 입력 토큰 | 출력 토큰 | 비용(USD) | 시간(초) |
| :- | :-: | -: | -: | -: | -: | -: | -: |
| 기본 도구만 | 33/33 | 41 | 30 | 896,447 | 8,624 | 1.2452 | 105.8 |
| 기본 도구 + lever | 33/33 | 35 (−15%) | 24 (−20%) | 801,265 (−11%) | 6,983 (−19%) | 1.1271 (−9%) | 86.8 (−18%) |
| lever 만 | 33/33 | 35 (−15%) | 24 (−20%) | 648,274 (−28%) | 7,412 (−14%) | 1.0981 (−12%) | 87.3 (−17%) |

과제별(Haiku). 기본 도구만 → 기본 도구 + lever → lever 만 순서입니다.

| 과제 | 모델 호출 | 입력 토큰 | 시간(초) | lever 선택 |
| :- | :-: | :-: | :-: | :-: |
| 버그 3개를 고쳐 테스트 통과시키기 | 4 → 4 → 4 | 100k → 106k → 88k | 9 → 8 → 7 | 3/3 |
| 함수를 새 모듈로 옮기고 import 전부 고치기 | 5 → 4 → 3 | 123k → 99k → 60k | 15 → 9 → 9 | 3/3 |
| 아무 데서도 안 쓰는 export 찾기 | 4 → 2 → 2 | 106k → 45k → 36k | 14 → 5 → 5 | 3/3 |
| 4 MB 로그에서 오류 통계 내기 | 4 → 3 → 2 | 87k → 69k → 36k | 7 → 5 → 4 | 3/3 |
| 함수와 테스트 추가 | 4 → 3 → 3 | 91k → 71k → 57k | 7 → 6 → 6 | 3/3 |
| 설정 파일 값을 모듈 15개에 반영 | 4 → 4 → 4 | 95k → 103k → 86k | 7 → 6 → 6 | 3/3 |
| 한 모듈에 기대는 파일 전부 찾기 | 3 → 2 → 2 | 70k → 45k → 36k | 12 → 7 → 6 | 3/3 |
| 660줄 모듈의 버그 2개 고치기 | 4 → 5 → 5 | 116k → 129k → 107k | 8 → 9 → 8 | 2/3 |
| 함수 시그니처와 호출부 전부 바꾸기 | 4 → 4 → 3 | 96k → 95k → 59k | 11 → 7 → 6 | 3/3 |
| 테스트를 깨뜨린 커밋 찾기 | 4 → 4 → 3 | 90k → 96k → 57k | 8 → 10 → 9 | 0/3 |
| 설정 파일 15개를 차례로 따라가기 | 16 → 2 → 2 | 355k → 45k → 36k | 14 → 3 → 3 | 3/3 |

숫자가 말하는 것:

- 이득은 과제의 모양에 따라 다릅니다. 앞 단계의 결과가 다음 단계를 정하는 일(파일 사슬, 여러 파일에 걸친 분석, 로그)에서는 실행 한 번이 여러 번의 모델 호출을 대신합니다. 사슬 과제는 16 → 2번이었습니다. "읽고, 고치고, 테스트하는" 일에서는 기본 도구도 한 번에 여러 호출을 보냅니다. 그런 일에서 lever 는 모델 호출 수가 같고, 도구 호출·출력 토큰·시간을 조금 줄입니다.
- 이득은 모델에 따라 다릅니다. Opus 는 기본 도구 호출을 잘 묶고 셸 반복문도 스스로 씁니다. 그래서 보통 설치의 절감이 모델 호출 15%, 시간 18%입니다. Haiku 는 34%, 35%입니다. 2026-12-28에 다시 쟀더니(Claude Code 2.1.356, lever 0.4.0) 보통 설치는 Haiku 5.5에서 모델 호출 33%와 시간 39%, Sonnet 5.6에서 14%와 17%를 줄였습니다. Opus 5.6에서는 호출과 시간이 그대로이고 비용만 10% 적었습니다. Opus 5.6은 셸 명령 여러 개를 스스로 한 번에 보내기 때문입니다.
- Haiku 합계의 큰 몫이 과제 하나에서 나옵니다. 사슬 과제를 빼면 보통 설치의 절감은 모델 호출 12%, 입력 토큰 12%입니다.
- lever 가 모든 과제에서 낫지는 않습니다. 660줄 모듈 과제에서는 두 모델 모두 lever 쪽이 모델 호출을 한 번 더 썼습니다. 답 한 번에 8,000자까지 담기므로 큰 파일 전체가 한 번에 돌아오지 않습니다.
- "lever 만" 방식은 기본 도구 6개의 설명도 빠져서 모델 호출마다 약 3,300 토큰이 더 줄어듭니다. Claude Code 를 이 방식으로 쓰려면 `claude --disallowedTools Bash Read Edit Write Glob Grep` 으로 시작합니다. `claude --tools ""` 로 시작하면 기본 도구가 모두 빠지고 lever 만 남습니다. 그때의 변화는 다음 측정에 있습니다.
- 보통 설치에서는 모델이 도구를 고릅니다. Haiku 는 33회 중 29회, Opus 는 33회 중 33회 lever 를 골랐습니다. 이 선택은 lever 안내문의 표현이 가릅니다. 안내문에 반복과 "앞 단계에서 이어지는 단계"를 적기 전에는 Haiku 가 9회 중 5회에서 사슬 파일 15개를 하나씩 읽었습니다.
- 줄마다 3회는 작은 표본이고, 같은 줄도 돌릴 때마다 모델 호출이 한 번씩 달라집니다. 같은 기록에서 무작위로 다시 뽑아 계산하면 Haiku 보통 설치의 모델 호출 절감은 29~38% 범위입니다. 이 숫자에 기대기 전에 쓰는 모델과 프로젝트로 직접 돌려 보세요.

전체 표, 이번 수정 전의 결과, 모델이 쓴 코드에서 드러난 문제, 답 길이 한도 세 가지 비교는 [bench/results/2026-11-24.md](bench/results/2026-11-24.md) 에 있습니다(영문). 12월의 세 모델은 [bench/results/2026-12-28-models.md](bench/results/2026-12-28-models.md) 에 있습니다(영문).

### Claude Code 의 Code Mode 와 나란히

Claude Code 에는 실험 기능인 자체 Code Mode 가 있습니다. 당시 공식 문서에는 터미널에서 직접 연 대화형 세션만 나와 있어서, `bench/stress/terminal.mjs` 가 같은 과제 11개를 tmux 로 띄운 대화형 세션에서 돌리고 세션 기록에서 숫자를 읽습니다. 모든 방식을 같은 종류의 세션에서 돌렸으므로 아래 줄은 모두 같은 조건입니다. Claude Haiku, 2026-11-24 의 Claude Code 2.1.331, 줄마다 3회, 세션 198개입니다.

| 과제 11개의 합 | 정답 | 모델 호출 | 입력 토큰 | 출력 토큰 | 비용(USD) | 시간(초) |
| :- | :-: | -: | -: | -: | -: | -: |
| 기본 도구만 | 33/33 | 59 | 2,236,725 | 18,925 | 0.0570 | 134.3 |
| Code Mode | 31/33 | 39 (−34%) | 995,811 (−55%) | 15,713 (−17%) | 0.0437 (−23%) | 106.5 (−21%) |
| 기본 도구 + lever | 33/33 | 38 (−36%) | 1,480,664 (−34%) | 12,825 (−32%) | 0.0447 (−22%) | 92.8 (−31%) |
| lever 만 | 33/33 | 37 (−37%) | 1,321,263 (−41%) | 13,030 (−31%) | 0.0433 (−24%) | 91.4 (−32%) |
| lever, 기본 도구 없음 | 32/33 | 39 (−34%) | 316,549 (−86%) | 12,778 (−32%) | 0.0209 (−63%) | 84.3 (−37%) |
| Code Mode + lever | 31/33 | 35 (−41%) | 924,652 (−59%) | 16,019 (−15%) | 0.0445 (−22%) | 105.5 (−21%) |

숫자가 보여 주는 것:

- **모델 호출 수와 비용은 같습니다.** Code Mode 는 모델 호출 39번, lever 보통 설치는 38번, lever 만 쓰는 방식은 37번이었습니다. 줄마다 3회로는 가를 수 없는 차이이고, 비용 차이도 3% 안입니다.
- **입력 토큰은 Code Mode 가 lever 보통 설치보다 적습니다. 도구 설명 때문입니다.** 모델 호출 한 번은 기본 도구가 있는 세션에서 35,472 토큰, lever 를 더하면 36,553 토큰, Code Mode 에서는 22,369 토큰에서 시작합니다. Code Mode 는 도구 설명 전체를 설명 하나로 바꿉니다. 그래서 lever 보통 설치가 Code Mode 보다 입력 토큰을 49% 더 읽었습니다. 그 대부분은 값이 싼 프롬프트 캐시에서 읽으므로 비용은 같습니다.
- **기본 도구를 모두 뺀 lever 가 가장 적게 읽습니다.** `claude --tools ""` 로 시작하면 lever 가 유일한 도구가 되고, 모델 호출 한 번이 5,779 토큰에서 시작합니다. 과제 11개의 입력 토큰이 Code Mode 보다 68% 적었고 비용은 절반쯤이었습니다. 대신 그 세션에는 하위 에이전트, 스킬, 웹 도구가 없습니다. Haiku 가 쓴 코드도 더 자주 실패했습니다. lever 실행 87번 중 12번이었고, 다른 도구 설명이 있을 때는 80번 중 2번이었습니다.
- **lever 가 더 빨랐고 답이 맞았습니다.** 보통 설치는 92.8초, Code Mode 는 106.5초였습니다. Code Mode 는 답 33개 중 2개가 틀렸습니다. 둘 다 4MB 로그 과제였습니다. 셸 결과에 로그 42,000줄 중 13,015줄만 담겼는데 알림이 없어서, 그 부분만 센 값이 답이 됐습니다.
- **Code Mode 의 코드는 83개 중 한 번도 실패하지 않았습니다.** lever 의 코드는 보통 설치에서 58번 중 4번 실패했습니다.
- **둘을 같이 켜도 얻는 것이 없습니다.** Code Mode 를 켜고 lever 를 연결한 세션 33개에서 모델은 lever 를 한 번도 쓰지 않았습니다.
- Haiku 만 잰 결과입니다. Code Mode 는 실험 기능이라 판마다 바뀔 수 있습니다.

정리하면, 둘 다 켤 수 있는 터미널 세션에서는 모델 호출 한 번이 하는 일이 비슷합니다. 지금은 Code Mode 가 `claude -p` 에서도 켜지지만, 여기서는 재지 않았습니다. Code Mode 가 켜지지 않는 곳(백그라운드 세션, 자체 이름표로 Claude Code 를 띄우는 앱, Codex 같은 다른 클라이언트)에서는 lever 가 그 일을 할 수 있습니다. 2026-12-23 에 Claude Code 2.1.354 와 lever 0.3.3 으로 다시 쟀습니다(줄마다 5회). 기본 도구를 모두 뺀 lever 는 Code Mode 보다 비용이 54%, 시간이 17% 적었고, 보통 설치는 비용과 시간이 비슷했습니다: [bench/results/2026-12-23-code-mode.md](bench/results/2026-12-23-code-mode.md)(영문). 방법, 과제별 표, 양쪽 코드에서 드러난 것은 [bench/results/2026-11-24-code-mode.md](bench/results/2026-11-24-code-mode.md) 에 있습니다(영문).

### Grok Build 에서

lever 는 MCP 서버라 다른 클라이언트에서도 쓸 수 있습니다. `bench/stress/grok.mjs` 가 같은 과제 11개를 Grok Build 1.0.92(`grok -p`, grok-4.7, reasoning effort xhigh)에서 돌립니다. Grok 기본 도구만 쓰는 방식과 lever 를 MCP 서버로 함께 둔 방식을 견주었고, 규칙이나 프롬프트로 lever 를 알려 주지 않았습니다. 2026-11-24, 줄마다 3회, 실행 66회입니다.

| 과제 11개의 합 | 정답 | 모델 호출 | 입력 토큰 | 출력 토큰 | 비용(USD) | 시간(초) |
| :- | :-: | -: | -: | -: | -: | -: |
| Grok 기본 도구만 | 33/33 | 82 | 3,654,872 | 30,687 | 1.1013 | 516.3 |
| Grok 기본 도구 + lever | 33/33 | 57 (−30%) | 2,497,992 (−32%) | 31,859 (+4%) | 0.8732 (−21%) | 544.5 (+5%) |

- **Grok 은 lever 를 스스로 골랐습니다.** 33회 중 29회입니다. Grok 은 MCP 도구를 도구 검색으로 찾는데, 서버의 안내문만으로 충분했습니다.
- **이득의 거의 전부가 과제 둘에서 나옵니다.** 파일 15개를 따라가는 과제가 모델 호출 16번에서 4번으로, 커밋을 찾는 bisect 과제가 16번에서 5번으로 줄었습니다. 나머지 과제 9개는 lever 없이 50번, lever 와 함께 48번입니다.
- **bisect 의 이득에는 특별한 원인이 있습니다.** lever 없는 실행 3회 중 2회에서, Grok 이 무인 실행이라는 이유로 모델의 셸 반복문을 실행하지 않았습니다. 권한 검사가 그 명령을 읽지 못했기 때문입니다. lever 안에서는 반복문이 코드라서 Grok 의 명령 검사가 적용되지 않습니다. 무인 실행에는 도움이 되지만, lever 안의 단계는 Grok 자체의 권한 규칙을 거치지 않는다는 뜻이기도 합니다.
- **시간은 줄지 않았습니다**(516초 대 544초). 세션마다 lever 를 찾는 데 모델 호출 한 번을 씁니다.
- **lever 는 Grok 의 맥락을 늘리지 않습니다.** Grok 은 MCP 서버의 도구 설명을 처음부터 싣지 않습니다.
- lever 의 코드는 62번 중 7번 실패했습니다. 그중 5번은 모델이 `$"npm test"` 처럼 템플릿 자리에 문자열을 쓴 것입니다.

방법과 과제별 숫자는 [bench/results/2026-11-24-grok.md](bench/results/2026-11-24-grok.md) 에 있습니다(영문).

### 모델 없이

`npm run bench` 는 이 저장소의 사본 위에서 짧은 일 네 가지를 모델 없이 두 방식으로 해 봅니다. 기본 도구 쪽은 단계마다 호출을 한 번씩 하고 Claude Code 도구가 돌려주는 출력(줄 번호가 붙은 Read, 절대 경로)의 글자 수를 셉니다. lever 쪽은 `run` 을 한 번 부르고 그 답의 글자 수를 셉니다. 토큰은 글자 수 ÷ 4 로 어림했습니다.

| 할 일 | 도구 호출 | 모델이 읽는 글자 | ≈ 토큰 | 줄어든 비율 |
| :- | :-: | -: | -: | -: |
| 가장 긴 소스 파일 세 개 | 16 → 1 | 184,831 → 129 | 46,208 → 32 | 99.9% |
| format.mjs 가 내보내는 이름마다 쓰는 파일 수 | 15 → 1 | 16,555 → 229 | 4,139 → 57 | 98.6% |
| 함수 이름 전부 바꾸기 | 5 → 1 | 34,525 → 158 | 8,631 → 40 | 99.5% |
| 테스트 돌리고 실패만 보고 | 1 → 1 | 6,798 → 416 | 1,700 → 104 | 93.9% |
| **네 가지 합계** | **37 → 4** | **242,709 → 932** | **60,677 → 233** | **99.6%** |

이름 바꾸기는 두 방식 모두 같은 파일을 남겼습니다. 기본 도구 쪽이 단계마다 호출을 한 번씩 하는 방식이라, 이 표는 lever 가 줄일 수 있는 최대치입니다. 실제 모델은 기본 도구로도 더 짧은 길을 자주 찾습니다(한 번에 여러 호출을 보내거나, 셸 명령 하나로 일을 끝냅니다). 그래서 위의 실제 Claude Code 측정에서는 줄어든 폭이 더 작습니다.

## 설치

```sh
npm install -g lever-code
lever install    # PATH 에 있는 Claude Code 와 Codex 에 lever 를 등록
lever doctor     # 설정을 점검하고 시험 실행을 한 번 함
```

- `lever install --claude` 나 `lever install --codex` 로 한쪽만 등록합니다. `--scope project` 는 지금 프로젝트에만 등록합니다(Claude Code).
- 다른 MCP 클라이언트에는 명령이 `lever`(인자 없음)인 stdio 서버를 추가하면 됩니다.
- 소스에서 설치: `git clone https://github.com/Junhan2/lever && cd lever && node bin/lever.mjs install`
- 지우기: `lever uninstall`
- `lever waits on` 을 켜면 Claude Code 의 Bash 명령에 든 `sleep` 도 일찍 끝납니다. [기다리기](#기다리기)를 보세요.

설치한 뒤 새 세션을 여세요. Claude Code 에서는 `/mcp` 목록에 `lever` 가 보입니다.

`claude -p` 는 권한을 물어볼 수 없어서, 기본 권한 모드에서는 도구를 허용할 때까지 lever 를 거절합니다. `claude -p --allowedTools mcp__lever__run < prompt.txt` 처럼 허용하세요. 그러면 `deny`·`ask` 규칙과 hook 이 막지 않는 한 lever 가 하는 모든 단계가 허용됩니다. [안전](#안전)을 보세요.

## 기다리기

한 개발자의 26일 치 세션(442개, 셸 명령 40,522개)에서 명령 시간의 절반이 기다림이었습니다. 105시간 중 52시간이 `sleep 290; tail build.log` 나 10초마다 로그를 들여다보는 루프였습니다. 확인할 수 있는 기다림의 45%는 로그의 마지막 줄이 나온 뒤에도 계속됐습니다.

lever 는 더 기다릴 것이 없으면 기다림을 끝냅니다. 방법은 두 가지입니다.

**무엇을 기다리는지 아는 `sleep`.** lever 의 명령에서, 그리고 `lever waits on` 을 켠 뒤에는 Claude Code 의 Bash 도구에서도 `sleep` 이 자기가 들어 있는 명령을 읽습니다. 뒤에 파일을 보는 일만 남아 있으면 그 파일을 쓰는 프로세스를 찾습니다. 이제 아무도 그 파일을 쓸 수 없으면 5분 뒤의 답은 지금의 답과 같으므로 바로 돌아옵니다.

```
$ sleep 290; tail -2 build.log
sleep: back after 41.3 of 290 s: what wrote build.log has ended
ld: symbol(s) not found for architecture arm64
```

모델이 새로 배울 것은 없습니다. 횟수가 정해진 루프(`for i in 1 2 3`)는 곧바로 다 돕니다. 기다리던 줄 없이 작업이 끝난 끝없는 루프(`until grep -q done build.log; do sleep 5; done`)는 명령 전체가 파일을 보는 일뿐일 때, 30초 뒤에 이유를 알리고 멈춥니다. 그 작업을 돌린 다른 에이전트가 아직 열려 있으면 멈추지 않습니다. 코드를 고쳐 다시 빌드할 수 있기 때문입니다.

**`until()`, 답을 기다리는 질문.** 질문이 들여다본 파일이 바뀔 때 다시 묻고, 답이 "예"가 되면 돌아옵니다. 영원히 "예"가 될 수 없으면 그 즉시 알리고 로그의 끝을 보여 줍니다.

```js
await $`(npm test; echo exit $?) > test.log 2>&1 &`
const [line] = await until(() => grep(/^exit/, 'test.log'))
```

Claude Code(Haiku)에게 다른 사람이 시작한 빌드를 기다리게 했습니다. 빌드는 40초 만에, 찾으라고 한 줄을 남기지 않고 죽었습니다. 다섯 번씩 돌렸고 열 번 모두 답은 맞았습니다.

| | 답이 나올 때까지 (초) |
| :- | :- |
| 이전 | 43, 43, 49, 462, 569 |
| `lever waits on` | 45, 48, 49, 51, 52 |

이 버전을 만드는 동안 같은 시험을 세 차례 했습니다. 이전에는 15번 중 8번이 7분을 넘겼고, 켠 뒤에는 15번 중 한 번도 없었습니다. 빌드가 성공하고 모델이 좋은 루프로 기다리는 경우에는 차이가 없습니다.

일찍 돌아오는 것은 다음이 모두 맞을 때뿐입니다. 파일을 쓰는 프로세스를 직접 봤고, 그 프로세스와 그 위의 스크립트가 끝났고, 이 셸이 시작한 다른 것도, 작업 직전부터 같은 폴더(또는 그 위나 아래 폴더)에서 셸이 시작한 것도 남아 있지 않고, 명령줄이나 스크립트에 그 파일 이름이 나오는 프로세스도 없습니다. 파일을 보기만 하는 것은 세지 않습니다. 그 밖에는 시킨 만큼 잡니다. `node bench/waits-soak.mjs` 는 열아홉 가지 모양의 무작위 작업을 돌려, 일찍 돌아온 순간의 파일과 끝난 뒤의 파일을 비교합니다.

- 다른 사용자, 컨테이너, 다른 컴퓨터의 작업은 볼 수 없고, 샌드박스 안에서는 아무것도 볼 수 없습니다. 이때는 끝까지 잡니다. 다만 볼 수 있는 프로그램이 같은 파일을 먼저 썼다면 일찍 돌아올 수 있습니다. 비슷한 때에 같은 폴더에서 시작한 서버가 돌고 있을 때도 그렇습니다. `until()` 은 이때도 답하고, 그 서버의 이름을 알려 줍니다.
- 누군가 나중에 작업을 다시 시작할지는 알 수 없습니다.
- 파일 이름이 어디에도 드러나지 않으면, 다음 프로그램이 나중에 그 파일을 쓸지 알 수 없습니다. 작업보다 1분 넘게 먼저 돌던 것(빌드 데몬, 단계마다 따로 떼어 시작하는 스크립트), 다른 폴더에서 도는 것, `/` 로 옮겨 간 컴파일된 서비스입니다. 이때는 너무 짧게 잔 것처럼 일찍 들여다볼 수 있습니다.
- macOS 나 Linux, 그리고 `/usr/bin/perl` 이 필요합니다. 없으면 시스템의 `sleep` 을 씁니다.
- `lever waits` 는 켜져 있는지와 아낀 시간을 보여 줍니다. `lever waits off` 로 끕니다. `LEVER_WAITS=off` 는 lever 자신의 명령에서 끕니다.

## 모델이 받는 도구

도구는 `run` 하나입니다.

| 입력 | 뜻 |
| :- | :- |
| `code` | JavaScript. 맨 바깥에서 `await` 를 쓸 수 있습니다. 마지막 식이나 맨 바깥의 `return` 이 결과입니다. |
| `background` | `true` 면 작업으로 시작하고 바로 답합니다. |
| `timeout` | 실행을 멈출 때까지의 초(기본 600, 백그라운드 작업은 7200). |
| `lever_problem` | lever 자체가 잘못했거나 없는 기능을 한 문장으로 적는 칸. [lever 의 문제 알리기](#lever-의-문제-알리기)를 보세요. |

도구 설명은 약 1.6 KB 입니다. Claude Code 는 이 도구를 처음부터 올려 두므로(`anthropic/alwaysLoad`) 첫 호출 전에 도구 검색을 하지 않습니다. 모델에게 드물게 필요한 내용은 `help(주제)` 뒤에 있습니다.

### 코드 안에서 쓰는 함수

경로는 프로젝트 폴더 기준이고, 명령도 그 폴더에서 실행됩니다. 함수는 모두 비동기입니다.

| 함수 | 하는 일 |
| :- | :- |
| `` await $`cmd ${x}` `` | 셸 명령을 실행합니다. 끼워 넣은 값은 따옴표나 here-document 안에서도 글자 그대로 전달됩니다. 종료 코드가 0이 아니면 오류를 냅니다. 결과는 `{stdout, stderr, exitCode, ok}` 입니다. 명령이 시작되기 전에 `.nothrow()`, `.cwd(dir)`, `.env({...})`, `.timeout(ms)`, `.input(text)` 를 이어 붙이고, 그 뒤에 `.text()`, `.lines()`, `.json()` 을 붙입니다. 같은 설정을 옵션으로도 줄 수 있습니다: `` $({cwd, env, timeout, input})`...` ``. 백슬래시는 쓴 그대로 셸에 전달됩니다(`\.`, `\|`, `\1`). JavaScript 가 해석하는 `\n`, `\r`, `\t`, `\xNN`, `\uNNNN`, `` \` ``, `\$`, `\\` 만 예외입니다. |
| `await read(path, {from, to})` | 파일이나 그 일부 줄을 읽습니다. |
| `await write(path, 글이나 객체)` | 파일을 쓰고 폴더도 만듭니다. 객체는 JSON 으로 씁니다. |
| `await edit(path, old, new, {all})` | 글을 바꿉니다. `all` 이 없으면 찾는 글이 정확히 한 번 있어야 하고, 아니면 줄 번호나 힌트와 함께 오류를 냅니다. 모든 줄이 파일보다 더 또는 덜 들여쓰여 들어온 글도 찾아서 바꾸고, 그랬다고 답에 적습니다. 같은 파일을 한꺼번에 고쳐도 차례대로 실행되어 모두 반영됩니다. `edit(path, [[old, new], ...])`, `edit(path, text => newText)` 도 됩니다. |
| `await exists(path)`, `await ls(dir)` | 경로가 있는지 보고, 폴더를 나열합니다. `await` 없는 `exists` 는 promise 라서 조건에서 항상 참이 됩니다. 그런 호출은 답에서 알려 줍니다. |
| `await glob('src/**/*.ts')` | 파일 목록을 정렬해 돌려줍니다. 숨김 이름, `node_modules`, `.gitignore` 에 적힌 것은 건너뜁니다. ripgrep 이 있든 없든 같습니다. |
| `await grep(/re/i 또는 'text', {path, glob, context, files, count, max})` | ripgrep 으로(없으면 Node 로) 찾습니다. `[{file, line, text}]` 를 돌려주고 `file:line:text` 줄로 찍습니다. `{files: true}` 는 경로를, `{count: true}` 는 개수를 돌려줍니다. 폴더가 들어간 `glob`(`app/**/*.ts`)은 `path` 에서 시작해도 되고 프로젝트 폴더에서 시작해도 됩니다. JavaScript 만 아는 패턴(lookbehind, 역참조)은 같은 파일들을 Node 로 찾습니다. 정규식이 아닌 문자열은 글자 그대로 찾습니다. |
| `await until(() => 질문)`, `await until('job.log')` | 질문의 답이 나올 때까지, 또는 아무도 그 파일을 쓰지 않을 때까지 기다립니다. [기다리기](#기다리기)를 보세요. |
| `undo()` | 가장 최근에 파일을 바꾼 실행이 쓴 파일들을 되돌립니다. |
| `state` | 실행 사이에 유지되는 객체입니다. 변수는 유지되지 않습니다. 실행마다 범위가 따로입니다. |
| `jobs.list()`, `jobs.wait(id)`, `jobs.cancel(id)` | 백그라운드 작업. |
| `mcp.<서버>.<도구>(args)` | 코드 안에서 다른 MCP 서버를 부릅니다. Claude Code 설정, `.mcp.json`, lever 설정에 있는 stdio 서버가 대상입니다. `mcp.servers()`, `mcp.tools(이름)` 로 목록을 봅니다. |
| `help(주제)` | `shell`, `files`, `search`, `mcp`, `jobs`, `waits`, `output` 의 자세한 설명. |

Node 의 모듈(`import`, `require`)도 쓸 수 있지만 lever 의 검사를 거치지 않습니다. [안전](#안전)을 보세요. `process.kill(pid, 0)` 은 그 프로세스가 실행 중인지 알려 줍니다. 실제 신호와 `process.exit()` 는 거절하니 `` $`kill …` `` 과 `return` 을 쓰세요.

### 답의 모양

1. 코드가 찍은 로그, 그다음 결과. 문자열은 그대로 찍습니다. 객체는 한 줄짜리 값을 `key: value` 줄로 먼저 찍고, 여러 줄짜리 값은 `==> key <==` 줄 아래에 원문 그대로 찍습니다. 이렇게 돌아온 파일 글은 `edit` 에 그대로 넣을 수 있습니다. 객체 배열은 한 줄에 JSON 하나씩 찍습니다.
2. `---` 아래 요약: 종류별 단계 수, 읽은 바이트와 돌려준 바이트, 걸린 시간, 실패하거나 거절된 단계, 바뀐 파일(`undo()` 로 되돌릴 수 있다는 안내 포함), hook 이 남긴 메시지, 그리고 `await` 없이 부른 함수 같은 실수 안내.
3. 답이 8,000자를 넘게 되면 가장 긴 문자열부터 가운데를 자르고, 그래도 넘치면 긴 목록을 줄입니다. 필요한 만큼만 줄입니다. 전체 글은 본인만 읽을 수 있는 파일에 저장하고 그 경로를 답에 적습니다. 저장하는 글은 최대 16 MB 이고, 일주일이 지난 것은 서버가 시작할 때 지웁니다.
4. 오류가 나면 코드의 몇째 줄에서 났는지 알려 줍니다. 흔한 실수에는 고치는 법도 붙입니다: `(` 로 시작하는 줄 앞의 빠진 세미콜론, 함수와 같은 이름의 변수, 이전 실행에서 선언한 이름, `$` 에 없는 메서드. 없는 파일을 읽으면 그 폴더의 비슷한 이름을 알려 줍니다.

### 오래 걸리는 실행

실행은 10분, 백그라운드 작업은 2시간이 지나면 멈춥니다. Codex 는 MCP 도구를 60초까지만 기다리므로, Claude Code 가 아닌 클라이언트에서는 50초가 지나면 lever 가 먼저 답하고 실행을 작업으로 이어 갑니다. 모델은 `jobs.wait(id)` 로 결과를 받습니다. 끝없는 반복처럼 실행이 제어를 돌려주지 않으면 lever 는 그 실행 스레드를 새것으로 바꾸고, 실행이 띄운 프로세스를 끝내고, `state` 를 비운 채 다시 시작합니다. 코드가 남기고 간 오류(나중에 오류를 내는 타이머, 아무도 기다리지 않는 실패한 promise)로는 스레드가 끝나지 않습니다. 다음 답에 안내로 나옵니다.

## 안전

lever 는 코드 안의 모든 단계를 그 단계에 해당하는 Claude Code 도구 이름(`Bash`, `Read`, `Write`, `Edit`, `Glob`, `Grep`, `mcp__서버__도구`)으로 검사합니다.

1. **가드 모듈**: 직접 지정한 검사 파일입니다. [가드 모듈](#가드-모듈)을 보세요.
2. **Claude Code 의 권한 규칙**: 설정 파일의 `deny` 규칙은 그 단계를 거절합니다. `ask` 규칙도 거절하되, 그 호출은 평소 도구로 하라는 메시지를 모델에게 줍니다. 그러면 평소처럼 확인 창이 뜹니다. lever 가 직접 확인 창을 띄울 수는 없습니다.
3. **Claude Code 의 hook**: 도구 호출 앞뒤에 도는 `PreToolUse`·`PostToolUse` 명령을 문서에 적힌 입력, 종료 코드, JSON 필드 그대로 실행합니다.

2와 3은 lever 가 Claude Code 아래에서 돌 때 켜집니다. 다른 클라이언트(예: Codex)에서도 쓰려면 `LEVER_HOOKS=on`, 끄려면 `LEVER_HOOKS=off` 로 둡니다. `glob`, `grep`, `ls` 는 `Read` deny 규칙에 걸리는 파일을 목록에서 뺍니다.

**lever 는 격리 실행 환경(sandbox)이 아닙니다.** 코드는 사용자 권한으로 Node 작업 스레드에서 돕니다. 코드가 `import('node:fs')` 나 `require('node:child_process')` 를 쓰면 위 검사를 모두 건너뛸 수 있습니다. 검사는 평범한 함수 호출을 잡을 뿐, 검사를 피하려고 쓴 코드는 막지 못합니다. Bash 규칙이 명령 글자를 맞춰 보는 것도 Claude Code 와 같습니다. 에이전트의 Bash 도구를 믿는 만큼만 lever 를 믿고, 격리가 필요하면 클라이언트를 컨테이너나 가상 머신 안에서 돌리세요. Claude Code 에 들어 있는 Code Mode 도 같은 한계가 있습니다. 공식 문서에 따르면 JavaScript 자체와 그 안의 파일·MCP 호출은 sandbox 밖에서 돕니다.

### 가드 모듈

가드 모듈은 함수 하나를 내보냅니다. lever 는 단계마다 그 함수를 먼저 부릅니다.

```js
export default function ({ tool, input, cwd }) {
  // 거절하려면 이유(문자열)를, 모델에게 말을 전하려면 { note } 를, 통과시키려면 null 을 돌려줍니다.
}
```

[examples/guards/deny-paths.mjs](examples/guards/deny-paths.mjs) 는 `~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.config/gh`, `.env` 파일에 닿는 단계를 거절합니다. `LEVER_GUARDS=/경로/a.mjs:/경로/b.mjs` 나 설정 파일의 `guards` 목록으로 불러옵니다.

목록에 있는 guard 를 불러오지 못하면 lever 는 모든 단계를 거절하고 이유를 알려 줍니다. 설정 파일이 올바른 JSON 이 아니면 lever 는 시작하지 않습니다. `.cwd(dir)` 를 붙인 명령은 guard 에 `cd dir && 명령` 형태로도 전달되므로, 명령 글만 읽는 guard 도 폴더를 볼 수 있습니다.

## Claude Code 에 들어 있는 Code Mode 와 비교

Claude Code 는 v2.1.323(2026년 11월)에서 실험 기능 Code Mode 를 넣었습니다. 왼쪽 칸은 2026-12-23 에 읽은 [공식 문서](https://code.claude.com/docs/en/code-mode)와 [변경 기록](https://github.com/anthropics/claude-code/blob/main/CHANGELOG.md) 내용입니다. 공식 문서에는 아직 터미널만 나와 있습니다. `-p`, 백그라운드 세션, 앱 이름표에 관한 내용은 그날 Claude Code 2.1.354 에서 직접 확인한 것입니다. 같은 터미널 세션에서 둘을 나란히 잰 결과는 [측정](#claude-code-의-code-mode-와-나란히)에 있습니다.

| | 기본 Code Mode | lever |
| :- | :- | :- |
| 쓸 수 있는 곳 | 터미널에서 직접 연 대화형 세션, `claude -p`, Agent SDK. 새 백그라운드 세션, VS Code, 데스크톱 앱, 클라우드 세션, `CLAUDE_CODE_ENTRYPOINT` 를 따로 정하는 앱에서는 안 됨 | stdio 로 MCP 서버를 띄우는 클라이언트. Claude Code(터미널, `-p`, 백그라운드 세션), Codex, Grok Build 에서 시험함 |
| 켜는 방법 | 터미널: `CLAUDE_CODE_EXPERIMENTAL_CODE_MODE=1`. `claude -p`: `--settings '{"env":{"CLAUDE_CODE_EXPERIMENTAL_CODE_MODE":"1"}}'` 로만 켜짐. 환경변수만 주면 알림 없이 무시됨 | `lever install`. `claude -p` 에서는 권한 모드가 허용하지 않으면 `--allowedTools mcp__lever__run` 도 필요 |
| 모델과 계정 | Opus 5.5, Sonnet 5.5, Haiku 5.5, Fable 5.2 와 그 뒤 모델. Anthropic API, Bedrock, Google Cloud Agent Platform, Microsoft Foundry. 게이트웨이와, 직접 연결할 때의 API 키 도우미는 불가 | 클라이언트가 쓰는 그대로 |
| 꺼지는 기능 | Claude in Chrome, computer use, MCP events, 커넥터로 파일 보내기 | 없음. 평소 도구 옆에 도구 하나가 더 생길 뿐 |
| 세션 이어 하기 | Code Mode 를 끄고 이어 하면 대개 평소 도구로 완전히 바뀜(v2.1.339 부터) | 세션에 영향 없음 |
| 호출마다 하는 검사 | `deny`·`ask` 규칙, `PreToolUse` hook, 확인 창 | `deny` 규칙, `ask` 규칙(메시지와 함께 거절), `PreToolUse`·`PostToolUse` hook, 가드 모듈. 확인 창 없음 |
| 셸 격리 | 셸 명령은 Claude Code 의 sandbox 설정을 따름 | 적용 안 함 |
| 화면에 보이는 것 | 편집 변경 내역 같은 도구 호출 하나하나. 코드는 대화 기록 보기 화면에 | 코드와 답이 담긴 호출 하나 |
| 오래 걸리는 실행 | 10분. auto·bypass 모드에서는 백그라운드로 최대 2시간 | 10분. 백그라운드 작업 최대 2시간. 도구 제한 시간이 짧은 클라이언트에는 먼저 답함 |
| 큰 출력 | `REPL` 에 거는 `PostToolUse` hook 으로 바꿀 수 있음 | 8,000자 안으로 줄이고 전체는 파일로, 요약 줄 포함 |
| 코드에서 부르는 MCP 서버 | Claude Code 의 연결을 그대로 씀 | stdio 서버마다 lever 가 따로 띄움. HTTP 서버는 못 부름 |

## 한계

- 격리 실행 환경이 아닙니다. [안전](#안전)을 보세요.
- 확인 창이 없습니다. `ask` 규칙에 걸리면 그 단계는 거절됩니다.
- `mcp.<서버>` 는 stdio 서버를 따로 하나 더 띄웁니다. 클라이언트의 연결, 로그인, 상태를 같이 쓰지 않고, HTTP 서버에는 닿지 못합니다.
- Claude Code 화면에는 단계마다가 아니라 실행마다 도구 호출이 하나씩 보입니다.
- `edit` 는 UTF-8 글만 고칩니다. 다른 인코딩이면 바꾸지 않고 멈춥니다.
- 명령이 남겨 둔 프로세스(`server &`)는 명령이 끝난 뒤에도 세션이 끝날 때까지 돕니다. 그 뒤의 출력은 남기지 않습니다. 출력을 파일로 보낸 프로세스(`server > log 2>&1 &`)는 lever 가 알 수 없어 세션이 끝나도 남습니다.
- 안쪽 스크립트에 넣은 값(`` $`bash -c "cd ${dir}"` ``)은 바깥 셸에 맞춰서만 보호됩니다. `.cwd(dir)` 나 `.env({...})` 를 씁니다.
- 셸이 값을 어떻게 읽을지 확실하지 않으면 명령을 거절합니다. 예: `` "$(cat <<'EOF' … )" `` 안에 작은따옴표가 든 문구. `` git commit -m ${message} `` 를 씁니다.
- 프로젝트 파일을 `import()` 하면 처음 읽은 사본이 계속 쓰입니다. 그 뒤에 파일이 바뀌었으면 답에 안내가 나옵니다. 새 코드를 돌리려면 프로세스를 띄웁니다(`` $`node file.mjs` ``).
- ripgrep 이 없을 때 `.gitignore` 는 흔히 쓰는 문법만 따릅니다(주석, `!`, 위치가 고정된 패턴, 폴더 전용 패턴). `.git/info/exclude` 와 전역 ignore 파일은 읽지 않습니다.

## lever 의 문제 알리기

lever 의 버그나 빠진 기능을 가장 먼저 아는 쪽은 그것을 피해서 코드를 짜야 하는 에이전트이고, 그 에이전트만 알고 끝날 때가 많습니다. 그래서 에이전트는 피해 가는 바로 그 호출의 `lever_problem` 칸에 무엇이 잘못됐는지 적을 수 있습니다.

1. lever 는 그 문장을 직전 실행들의 코드와 답과 함께 사용자 컴퓨터의 `~/.local/state/lever/reports` 에 남깁니다. 아무것도 보내지 않습니다.
2. 답에는 사용자 앞으로 쓴 쪽지가 붙고, 에이전트가 자기 답에서 전해 줍니다. 다른 에이전트 밑에서 일하는 에이전트의 말은 사용자에게 닿지 않을 수 있으므로, 사용자가 볼 때까지 이후 세션에서 두 번까지 다시 알립니다.
3. `lever report` 는 남은 기록을 보여 줍니다. `lever report 3 send` 는 3번 내용을 채운 GitHub 새 이슈 화면을 엽니다. 읽고, 고치고 싶은 곳을 고친 다음, 그 화면의 버튼을 직접 눌러야 이슈가 올라갑니다. `lever report 3 drop` 은 3번을 더 알리지 않게 합니다.

이슈 화면에는 그 문장과 lever·클라이언트·Node·운영체제의 버전만 들어갑니다. 문장에서도 사용자 폴더의 경로, 메일 주소, 키처럼 보이는 글자는 먼저 지웁니다. 코드와 답은 사용자 컴퓨터에만 남습니다. `lever report 3` 이 그것을 보여 주므로, 직접 고치거나 에이전트에게 고치게 할 때 쓰면 됩니다([CONTRIBUTING.md](CONTRIBUTING.md), 영어).

같은 문제를 다른 말로 적어도 같은 번호에 쌓입니다. 프로젝트의 오류나 에이전트가 짠 코드의 오류는 이 칸에 적는 것이 아닙니다. `LEVER_REPORTS=off` 로 두면 이 기능이 모두 꺼지고 입력 칸도 없어집니다.

## 설정

환경 변수가 먼저이고, 그다음 `~/.config/lever/config.json`(또는 `LEVER_CONFIG` 가 가리키는 파일), 마지막이 기본값입니다.

| 환경 변수 | 설정 키 | 기본값 | 뜻 |
| :- | :- | :- | :- |
| `LEVER_MAX_OUTPUT` | `maxOutput` | `8000` | 답 하나에 담는 최대 글자 수. 넘으면 나머지는 파일로 |
| `LEVER_TIMEOUT_MS` | `timeoutMs` | `600000` | 실행 제한 시간 |
| `LEVER_BACKGROUND_TIMEOUT_MS` | `backgroundTimeoutMs` | `7200000` | 백그라운드 작업 제한 시간 |
| `LEVER_AUTO_BACKGROUND_MS` | `autoBackgroundMs` | Claude Code 는 `0`(끔), 다른 클라이언트는 `50000` | 아직 도는 실행을 작업으로 넘기는 시점 |
| `LEVER_HOOKS` | `hooks` | `auto` | 권한 규칙과 hook: `on`, `off`, `auto`(Claude Code 아래서 켜짐) |
| `LEVER_GUARDS` | `guards` | 없음 | 가드 모듈, `:` 로 구분 |
| `LEVER_SHELL` | `shell` | `bash`, 없으면 `sh` | `$` 가 쓰는 셸 |
| `LEVER_WAITS` | `waits` | `on` | `off`: lever 의 명령에서 시스템의 `sleep` 을 씁니다 |
| `LEVER_SPILL_DIR` | `spillDir` | `<tmp>/lever-<uid>` | 긴 답을 저장하는 곳 |
| `LEVER_REPORTS` | `reports` | `~/.local/state/lever/reports` | lever 의 문제를 남기는 곳, 또는 `off` |
| `LEVER_MCP_IMPORT` | `mcpImport` | `claude:project` | `mcp` 에 넣을 서버 목록: `claude`(Claude Code 설정), `project`(`.mcp.json`) |
| | `mcpServers` | 없음 | 더 쓸 MCP 서버, `.mcp.json` 형식 |
| `LEVER_RG` | | `PATH` 의 ripgrep | 쓸 ripgrep 경로, 또는 `off` |

프로젝트 폴더는 클라이언트가 `CLAUDE_PROJECT_DIR` 를 주면 그것이고, 아니면 클라이언트가 lever 를 띄운 폴더입니다.

Claude Code 에서는 실행이 에이전트를 따라 그 프로젝트의 git worktree 로 갑니다. 세션이 옮겨 간 worktree(`EnterWorktree`)나 하위 에이전트가 따로 가진 worktree(`isolation: "worktree"`)입니다. 경로와 명령은 거기서 시작하고, 프로젝트 설정 파일의 규칙은 두 폴더 모두에 적용됩니다. 어느 에이전트가 부른 것인지 알 수 없으면 어느 폴더에서 실행했는지 답에 적습니다. `/cd` 로 다른 저장소로 옮긴 세션은 따라가지 않습니다.

## 명령

| 명령 | 하는 일 |
| :- | :- |
| `lever` | stdin·stdout 으로 MCP 서버를 시작합니다. 클라이언트가 이것을 실행합니다 |
| `lever run -e 'code'`, `lever run file.js`, `lever run -` | 지금 폴더에서 코드를 한 번 실행하고 답을 찍습니다 |
| `lever install`, `lever uninstall` | Claude Code 와 Codex 에 lever 를 등록하거나 뺍니다(`--claude`, `--codex`, `--scope`, `--force`, `--dry-run`) |
| `lever waits`, `lever waits on`, `lever waits off` | Claude Code 의 Bash 명령에서 `sleep` 이 일찍 끝나게 하는 기능을 보여 주거나, 켜거나, 끕니다. `settings.json` 의 `SessionStart` hook 하나입니다 |
| `lever report`, `lever report 3`, `lever report 3 send`, `lever report 3 drop` | 에이전트가 적어 둔 lever 의 문제를 보여 주거나, 하나를 그때의 실행과 함께 보여 주거나, GitHub 이슈 화면을 열거나, 더 알리지 않게 합니다 |
| `lever doctor` | Node, ripgrep, hook, 가드 모듈, MCP 서버, 등록 상태를 점검하고 시험 실행을 한 번 합니다 |

## 개발

```sh
npm test                       # 단위 시험과 stdio 시험
npm run edge                   # 실제 서버에 엣지케이스 67개를 돌림. 모델 없음
node bench/waits-soak.mjs      # 무작위 작업과 기다림. 파일이 완성되기 전에 돌아오는 sleep 이 없어야 합니다
node bench/shell-fuzz.mjs      # 무작위 셸 문법에 악성 값을 넣는 검사. 하나도 실행되면 안 됩니다
npm run bench                  # 모델 없이 재는 측정
npm run stress -- --model haiku --repeats 3    # 실제 Claude Code 로 여러 단계 과제 11개를 잼. 본인 Claude Code 계정을 씀
node bench/stress/terminal.mjs --model haiku    # 같은 과제를 터미널 세션에서 잼. Claude Code 의 Code Mode 포함, tmux 필요
node bench/stress/grok.mjs --repeats 3         # 같은 과제를 Grok Build 에서 잼. 본인 Grok 계정을 씀
node bench/stress/selftest.mjs # 과제 채점기 자체 점검
node bench/live.mjs haiku 3    # 실제 Claude Code 로 짧은 과제 4개를 잼
```

## 앞선 작업

- [CodeAct](https://arxiv.org/abs/2402.01030)(ICML 2024): JSON 도구 호출 대신 코드로 행동하는 에이전트가 더 적은 턴으로 더 자주 성공한다는 것을 보였습니다.
- Armin Ronacher, [Your MCP Doesn't Need 30 Tools: It Needs Code](https://lucumr.pocoo.org/2025/8/18/code-mcps/)(2025년 8월)
- Cloudflare, [Code Mode: the better way to use MCP](https://blog.cloudflare.com/code-mode/)(2025년 9월), [`@cloudflare/codemode`](https://developers.cloudflare.com/agents/tools/codemode/)
- Anthropic, [Code execution with MCP](https://www.anthropic.com/engineering/code-execution-with-mcp)(2025년 11월), [programmatic tool calling](https://platform.claude.com/docs/en/agents-and-tools/tool-use/programmatic-tool-calling)
- Claude Code 의 [Code Mode](https://code.claude.com/docs/en/code-mode)(v2.1.323), Codex 의 code mode(`features.code_mode`, 아직 개발 중)

lever 는 내 컴퓨터에서 도는 코딩 에이전트를 위한 도구입니다. 셸·파일·검색·MCP 를 도구 하나로 묶어 모든 클라이언트와 세션 종류에서 쓰게 하고, 단계마다 Claude Code 의 권한 규칙과 hook 을 그대로 거치게 합니다.

## 라이선스

MIT
