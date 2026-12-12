namespace ChatApp.Common;

/// <summary>
/// Base type for expected, client-facing failures. The message is safe to return to callers;
/// <see cref="ErrorHandling.GlobalExceptionHandler"/> maps it to a ProblemDetails response and
/// <see cref="Hubs.HubExceptionFilter"/> to a HubException.
/// </summary>
public abstract class AppException(string message, Exception? innerException = null)
    : Exception(message, innerException)
{
    public abstract int StatusCode { get; }
    public abstract string Title { get; }
}

public sealed class BadRequestException(string message) : AppException(message)
{
    public override int StatusCode => StatusCodes.Status400BadRequest;
    public override string Title => "Bad Request";
}

public sealed class UnauthorizedException(string message) : AppException(message)
{
    public override int StatusCode => StatusCodes.Status401Unauthorized;
    public override string Title => "Unauthorized";
}

public sealed class NotFoundException(string message) : AppException(message)
{
    public override int StatusCode => StatusCodes.Status404NotFound;
    public override string Title => "Not Found";
}

public class ConflictException(string message, Exception? innerException = null)
    : AppException(message, innerException)
{
    public override int StatusCode => StatusCodes.Status409Conflict;
    public override string Title => "Conflict";
}

/// <summary>Raised by the unit of work when the database reports a unique-constraint violation.</summary>
public sealed class DuplicateKeyException(string? constraintName, Exception innerException)
    : ConflictException("The resource already exists.", innerException)
{
    public string? ConstraintName { get; } = constraintName;
}

public sealed class ServiceUnavailableException(string message) : AppException(message)
{
    public override int StatusCode => StatusCodes.Status503ServiceUnavailable;
    public override string Title => "Service Unavailable";
}
