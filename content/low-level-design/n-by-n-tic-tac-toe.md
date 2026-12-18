---
number: 4
title: N x N Tic-Tac-Toe
summary: Model a configurable board game with strict turn rules, pluggable win conditions, efficient winner detection, and safe concurrent moves.
readTime: 24 min read
concepts:
  - Domain modeling
  - Strategy pattern
  - State machine
  - Incremental counters
  - Invariants
  - Concurrency
---

## DSA Concepts Used

### Two-dimensional array

An N x N array maps directly to board coordinates and provides O(1) cell access. Its O(N squared) memory is unavoidable if the full board must be displayed. A sparse hash map is useful only when N is enormous and few cells are occupied, which is not the normal Tic-Tac-Toe workload.

### Incremental counting

When the win condition is a complete row, column, or diagonal, four families of counters replace repeated board scans. A move updates one row, one column, and at most two diagonals. Winner detection becomes O(1), compared with O(N) for checking lines or O(N squared) for rescanning the board.

Signed counters work for exactly two marks: add `+1` for X and `-1` for O. An absolute count of N signals a win. With more players, use a counter per player and line instead.

### Direction vectors

For configurable K-in-a-row, examine four undirected line families: horizontal, vertical, main diagonal, and anti-diagonal. Direction vectors `(0,1)`, `(1,0)`, `(1,1)`, and `(1,-1)` avoid duplicating traversal logic. Count outward in both directions from the last move. Only the last move can create a new winning line, so a full-board scan is unnecessary.

### State machine and command history

The game moves from `IN_PROGRESS` to one terminal state: X won, O won, or draw. An append-only move list records command order and can rebuild the board through replay. This introduces event-sourcing ideas in a small, understandable domain.

### Complexity trade-off

The full-line algorithm uses O(N) extra memory and O(1) time per move. General K-in-a-row uses O(1) extra memory and O(K) time. Dynamic-programming tables can restore O(1) queries at O(N squared) extra memory, but that complexity is rarely justified for an interactive game.

## Java Concepts Used

### Domain types and records

Records such as `Position`, `Player`, `Move`, and `MoveResult` make values immutable and give structural equality useful in tests. Enums define the closed sets of marks and statuses. Domain-specific exceptions communicate why a command failed.

### Encapsulation

`Board` owns the cell array and never exposes it directly. `Game` is the aggregate root that protects turn, board, status, and history together. Returning immutable snapshots prevents UI code from changing domain state or observing it halfway through a move.

### Strategy pattern

`WinRule` separates winner-detection policy from game orchestration. `FullLineWinRule` and `KInARowRule` can vary without adding conditionals throughout `Game`. Each stateful strategy instance belongs to one game.

### Synchronization

A `ReentrantLock` serializes the complete move operation. A thread-safe array alone would be insufficient because validating the turn, placing a mark, determining status, recording history, and changing the turn must be atomic together.

### Collections and unmodifiable views

Keep history in an `ArrayList` for O(1) append and indexed sequence access. Expose `List.copyOf(history)` rather than the mutable list. This is an important distinction between private mutability and leaked mutability.

## Requirements and Invariants

Build a game on an N x N board for two players. Players alternate turns, a cell can be claimed once, and the game ends with a win or draw. The win length K is configurable from 3 through N.

The core invariants are more important than the UI:

- The board size and win length never change after construction.
- Exactly one player owns each occupied cell.
- Only the expected player may move.
- No move is accepted after the game reaches a terminal state.
- A successful move and its resulting status change are one atomic operation.

Use types to make illegal states harder to express.

```java
public enum Mark { X, O }
public enum GameStatus { IN_PROGRESS, X_WON, O_WON, DRAW }

public record Position(int row, int column) {}
public record Player(UUID id, String displayName, Mark mark) {}
public record Move(long sequence, Player player, Position position,
                   Instant playedAt) {}

public record MoveResult(Move move, GameStatus status, Mark nextTurn) {}
```

## Board Encapsulation

The board owns cell validation and mutation. Do not expose its mutable array.

```java
public final class Board {
    private final Mark[][] cells;
    private int occupied;

    public Board(int size) {
        if (size < 3) throw new IllegalArgumentException("size must be >= 3");
        this.cells = new Mark[size][size];
    }

    public int size() { return cells.length; }
    public int occupied() { return occupied; }

    public void place(Position p, Mark mark) {
        requireInside(p);
        if (cells[p.row()][p.column()] != null) {
            throw new CellOccupiedException(p);
        }
        cells[p.row()][p.column()] = Objects.requireNonNull(mark);
        occupied++;
    }

    public Mark at(Position p) {
        requireInside(p);
        return cells[p.row()][p.column()];
    }

    private void requireInside(Position p) {
        if (p.row() < 0 || p.row() >= size()
                || p.column() < 0 || p.column() >= size()) {
            throw new InvalidPositionException(p);
        }
    }
}
```

In production, return an immutable board snapshot to observers. A snapshot prevents the presentation layer from racing with a move or modifying state accidentally.

## Pluggable Win Rules

Winner detection is a policy, so represent it with the Strategy pattern.

```java
public interface WinRule {
    boolean isWinningMove(Board board, Position lastMove, Mark mark);
}
```

When K equals N, maintain row, column, and diagonal counters for O(1) detection. With two players, signed counters are compact: add `+1` for X and `-1` for O. An absolute value of N means a win.

```java
public final class FullLineWinRule implements WinRule {
    private final int[] rows;
    private final int[] columns;
    private int diagonal;
    private int antiDiagonal;

    public FullLineWinRule(int size) {
        rows = new int[size];
        columns = new int[size];
    }

    @Override
    public boolean isWinningMove(Board board, Position p, Mark mark) {
        int delta = mark == Mark.X ? 1 : -1;
        int size = board.size();
        rows[p.row()] += delta;
        columns[p.column()] += delta;
        if (p.row() == p.column()) diagonal += delta;
        if (p.row() + p.column() == size - 1) antiDiagonal += delta;
        return Math.abs(rows[p.row()]) == size
                || Math.abs(columns[p.column()]) == size
                || Math.abs(diagonal) == size
                || Math.abs(antiDiagonal) == size;
    }
}
```

This rule is stateful and must receive each accepted move exactly once. It should be owned by one game, not shared.

## Configurable K-in-a-Row

For K less than N, count matching marks outward from the last move in four line directions. There is no need to scan the full board because only the latest move can create a new winner.

```java
public final class KInARowRule implements WinRule {
    private static final int[][] DIRECTIONS = {
            {0, 1}, {1, 0}, {1, 1}, {1, -1}
    };
    private final int target;

    public KInARowRule(int target) { this.target = target; }

    @Override
    public boolean isWinningMove(Board board, Position p, Mark mark) {
        for (int[] d : DIRECTIONS) {
            int total = 1
                    + count(board, p, mark, d[0], d[1])
                    + count(board, p, mark, -d[0], -d[1]);
            if (total >= target) return true;
        }
        return false;
    }

    private int count(Board board, Position origin, Mark mark, int dr, int dc) {
        int matches = 0;
        for (int step = 1; step < target; step++) {
            Position next = new Position(origin.row() + dr * step,
                    origin.column() + dc * step);
            if (next.row() < 0 || next.row() >= board.size()
                    || next.column() < 0 || next.column() >= board.size()
                    || board.at(next) != mark) break;
            matches++;
        }
        return matches;
    }
}
```

This costs O(K) per move and O(1) additional memory. More complex games with many players or repeated board analysis can use directional dynamic-programming tables at O(N squared) memory.

## Game Aggregate and State Transitions

The game is the aggregate root. It validates a command, mutates the board, updates the rule, derives status, records history, and changes the turn under one lock.

```java
public final class TicTacToeGame {
    private final Board board;
    private final Player x;
    private final Player o;
    private final WinRule winRule;
    private final Clock clock;
    private final List<Move> history = new ArrayList<>();
    private final ReentrantLock lock = new ReentrantLock();
    private Mark turn = Mark.X;
    private GameStatus status = GameStatus.IN_PROGRESS;

    public MoveResult play(UUID playerId, Position position) {
        lock.lock();
        try {
            if (status != GameStatus.IN_PROGRESS) throw new GameFinishedException();
            Player player = playerFor(playerId);
            if (player.mark() != turn) throw new OutOfTurnException(turn);

            board.place(position, turn);
            Move move = new Move(history.size() + 1L, player, position, clock.instant());
            history.add(move);

            if (winRule.isWinningMove(board, position, turn)) {
                status = turn == Mark.X ? GameStatus.X_WON : GameStatus.O_WON;
            } else if (board.occupied() == board.size() * board.size()) {
                status = GameStatus.DRAW;
            } else {
                turn = turn == Mark.X ? Mark.O : Mark.X;
            }
            return new MoveResult(move, status,
                    status == GameStatus.IN_PROGRESS ? turn : null);
        } finally {
            lock.unlock();
        }
    }
}
```

Lock the aggregate, not individual cells. Cell-level locking could permit two valid simultaneous moves even though the game has only one current player. In a distributed service, optimistic locking with a persisted game version provides the same serialization boundary across processes.

## Extensions and Design Decisions

An AI opponent can implement a `MovePolicy` such as random, minimax, or Monte Carlo tree search. Persistence can store moves as an append-only event stream and rebuild state by replay. Undo requires explicit rules because it must reverse board state, winner-rule counters, history, and status atomically.

Separate domain exceptions from transport responses. `OutOfTurnException` may map to HTTP 409, while an invalid coordinate maps to 400. Idempotency keys are useful for network clients so a retried move is returned rather than applied twice.

## Testing Strategy

Test every direction, corners, overlapping sequences, K less than N, a full-board draw, occupied cells, incorrect turns, and moves after completion. Use parameterized tests to rotate and reflect winning boards. Verify rejected commands do not alter the board, history, turn, or counters.

A concurrency test starts two commands for the current player together. Only one can succeed; the other must observe the updated turn or occupied cell. Property tests generate legal games and assert occupied count equals history size, marks alternate, and no accepted move follows a terminal result.

## Complexity

The board uses O(N squared) memory. A full-line rule evaluates a move in O(1) time with O(N) counters. A configurable K rule evaluates in O(K) time with O(1) extra memory. A single game lock limits one game to sequential moves, which matches the domain and still allows independent games to run concurrently.
