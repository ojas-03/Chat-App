namespace ChatApp.Repositories.Interfaces;

/// <summary>
/// Commits the changes staged through the repositories (<c>Add</c>, edits to tracked entities).
/// Repository methods documented as "executes immediately" bypass this and run their own SQL.
/// </summary>
public interface IUnitOfWork
{
    /// <exception cref="Common.DuplicateKeyException">A unique constraint was violated.</exception>
    Task SaveChangesAsync(CancellationToken cancellationToken);

    /// <summary>
    /// Runs <paramref name="operation"/> in a database transaction under the retry strategy. The
    /// operation may be re-run after a transient failure, so it must not have external side effects.
    /// </summary>
    Task ExecuteInTransactionAsync(Func<CancellationToken, Task> operation, CancellationToken cancellationToken);
}
