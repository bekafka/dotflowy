# Upstream issue drafts — cameronapak/dotflowy

Four separate issues. Titles follow the repo's imperative style. Bodies are
deliberately short; each one names the current behaviour, the wanted behaviour,
and why it matters. Trim or re-word before posting.

---

## 1. Don't create nodes just for looking at a date

**Title:** `Don't mint empty daily notes when browsing the calendar`

**Body:**

> **What happens now.** Opening a day — from the week strip, the month picker,
> or the Today button — runs get-or-create, which materialises the day node plus
> the `Daily > Year > Month > Week` scaffold around it. Picking a date you only
> wanted to look at leaves an empty bullet in the outline, and clicking through a
> few dates leaves a small forest of them.
>
> **What I'd like.** Reading should be free. A day (and its scaffold) should be
> written only when something is actually typed or dropped into it — the way the
> Day stream already defers creation to the first keystroke. Browsing the strip
> and the month picker should show an empty placeholder box, not a node.
>
> **Why it matters.** It makes the daily notes tree noisy, and "clean up the
> empty days I accidentally created" is busywork nobody asked for. Repeating the
> same date is fine — once a day has content, nothing changes.

---

## 2. Calendar list with several days visible side by side

**Title:** `Show several days side by side in the calendar list`

**Body:**

> **What happens now.** The week strip is a navigation aid (seven pills plus
> content dots) and the Day stream stacks neighbouring days vertically, one
> column. To compare what I wrote Monday against Wednesday — or to drag
> something from one day to another — I scroll and lose the context.
>
> **What I'd like.** A calendar/agenda view that shows more than one day at a
> time: side-by-side day columns (Logseq's journal style), newest first or
> oldest first, following the same scroll and caret rules as the stream. Even
> two columns on a laptop and one on a phone would already change how I plan a
> week. Dropping a bullet on a date column should move it to that day — the
> existing move-to-day path already does the work, it just has no wide target
> to drop onto.
>
> **Why it matters.** Daily notes are the one place where "what did I do across
> these days" is the actual question, and a single column answers it badly.

---

## 3. Hide the mobile dock while scrolling

**Title:** `Hide the Home/Today dock while the outline is scrolling`

**Body:**

> **What happens now.** Below 768px the dock sits at the bottom of the screen.
> It hides while the software keyboard is open and while the editing actions
> bar is up, but it stays parked over the content while I read or scroll.
>
> **What I'd like.** Scroll down and the dock slides away; scroll up (or stop at
> the bottom) and it comes back — the behaviour of every tab bar on iOS. It
> should also step aside for the quick-add and other bottom sheets, not sit
> under them.
>
> **Why it matters.** On a 390×844 phone the dock plus the safe area eats about
> 10% of the reading column, and the bottom line of a long bullet is exactly
> where the thumb-write zone is. It also currently overlaps the last row when
> the caret is parked at the end of a note.

---

## 4. Node dragging on mobile is hard to reach

**Title:** `Make dragging a node reachable on a phone`

**Body:**

> **What happens now.** Reordering works on touch: press and hold the bullet
> dot for about a third of a second, then drag. In practice on a phone it is
> hard to start — the dot is a small target in the left gutter, the hold has to
> win against the browser's pan gesture, and any early movement turns into a
> scroll instead.
>
> **What I'd like.** A way to start a drag that a thumb can actually find and
> hold: a longer, forgiving press anywhere on the row (or a dedicated drag
> handle that appears on touch), with a clear "lifted" state so I can tell the
> drag has started before I move. The drop indicator and auto-scroll are
> already good once the gesture is going.
>
> **Why it matters.** Outlining on a phone is mostly reorganising, and the one
> gesture that reorganises is currently the hardest one to trigger. On top of
> that, a long-press that misses costs a second and often moves the caret
> instead of the bullet.

---


**1. `Don't mint empty daily notes when browsing the calendar`**

> **现在**：打开某一天（周条、月份选择器、Today 按钮）会跑 get-or-create，把当天节点连同 `Daily > 年 > 月 > 周` 整条脚手架写进大纲。只是看一眼日期，也会留下一个空 bullet，点几个日期就留下一小片。
> **希望**：只读不写。只有真的输入或拖入内容时才创建节点——就像 Day stream 已经做的那样，把创建推迟到第一次按键。浏览周条和月份选择器时应该显示占位框，而不是节点。
> **为什么**：日笔记树会越来越脏，「清理不小心建出来的空日」是没人要求的家务。同一天再进当然没影响，有内容之后照旧。

**2. `Show several days side by side in the calendar list`**

> **现在**：周条只是导航（七个胶囊 + 内容点），Day stream 把相邻的日期竖着堆成一列。想比较周一周三写了什么、或者把一条从一天拖到另一天，只能滚动，滚完就丢了上下文。
> **希望**：一个能同时看到多天的日历/议程视图，按天并排成列（Logseq journal 那种），新的在前或旧的在前都行，滚动和光标规则沿用 stream。笔记本两列、手机一列就已经能改变我规划一周的方式。把 bullet 拖到某个日期列＝移动到那天——现有的 move-to-day 逻辑已经能干活，只是没有足够大的落点。
> **为什么**：日笔记里真正的问题是「这几天我都做了什么」，单列回答得很差。

**3. `Hide the Home/Today dock while the outline is scrolling`**

> **现在**：窄屏下 dock 停在屏幕底部。键盘弹起时隐藏，编辑操作条出现时也让位，但平时阅读、滚动时它一直压在内容上。
> **希望**：下滑时收起，上滑（或滚到底停住）时回来——iOS 标签栏的常规行为。也应该让开 quick-add 和其它底部面板，而不是被它们盖住。
> **为什么**：390×844 的机器上，dock 加安全区吃掉阅读区约 10%，而长 bullet 的最后一行恰好就在拇指书写区。光标停在笔记末尾时它还会压住最后一行。

**4. `Make dragging a node reachable on a phone`**

> **现在**：触屏其实能拖——按住左侧圆点约 0.35 秒再拖。但手机上很难起手：圆点是左边沟里的小目标，长按要和浏览器的平移手势抢，早动一点就变成滚动。
> **希望**：一个拇指真能找到、能按住的起手方式——整行长按（放宽容错时间），或者触屏下出现一个专用拖拽把手，并且在拖动真正开始前给出明确的「已抬起」状态。拖起来之后，落点指示和边缘自动滚动都很好用。
> **为什么**：手机上做大纲大部分时间都在重新组织，而唯一能重新组织的手势恰恰最难触发。长按没按准，代价是一秒钟，而且常常变成移动光标而不是移动那条。

---
