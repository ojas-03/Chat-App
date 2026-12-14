namespace Orvyx.Common;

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

    /// <summary>Machine-readable code clients can branch on; becomes the ProblemDetails type.</summary>
    public virtual string? ProblemType => null;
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

/// <summary>The recipient's identity key is not the one the message was encrypted for.</summary>
public sealed class RecipientKeysChangedException()
    : ConflictException("The recipient's keys have changed. Fetch their new keys and try again.")
{
    public override string? ProblemType => "recipient-keys-changed";
}

/// <summary>The user already has the maximum number of open resend requests.</summary>
public sealed class TooManyResendRequestsException()
    : ConflictException("Too many open resend requests. Wait for the senders to answer or for them to expire.")
{
    public override string? ProblemType => "too-many-resend-requests";
}
